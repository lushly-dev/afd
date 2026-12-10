/**
 * @fileoverview `loam-batch-review` (Mail step F9, L4): a Loam kit element for reviewing a batch
 * of proposed changes. Shows shared content once, what differs per item, takes one approval for
 * the batch, and plans parts within Loam's confirmation ceiling (200 values, 64 KiB) using the
 * SDK's `measurePreview`.
 *
 * Lazy-chunk rule (`loam-design`): imports nothing first paint holds beyond FAST's `css`, `html`,
 * `observable`, `attr`, `Observable` and `Updates` (no `ref`, `repeat` or `when`), uses
 * `violet-listbox`, `violet-option` and `loam-empty-state` by tag name, and reconciles its list
 * with the DOM API by id.
 */

import { attr, FASTElement, html, Observable, observable, Updates } from '@lushly-dev/fast-element';
import type {
	BatchFieldV1,
	BatchItemV1,
	BatchNoticeV1,
	BatchOutcomeV1,
	BatchPreviewV1,
	BatchV1,
} from '@lushly-dev/loam-sdk';
import {
	computeWordDiff,
	estimatePartCount,
	findCompareField,
	formatTime,
	planPartSize,
} from './batch-review-plan.js';
import { BatchReviewController, type BatchReviewPhase } from './batch-review-state.js';
import { styles } from './batch-review-styles.js';

export type { BatchReviewPhase };

interface ListboxHost extends HTMLElement {
	activeValue: string;
	selectedValues: string[];
	multiple: boolean;
	options?: Array<HTMLElement & { value: string; selected: boolean }>;
}

const template = html<LoamBatchReview>`
	<section
		class="batch-review"
		role="region"
		aria-label="${(x) => x.heading || 'Review batch'}"
		aria-busy="${(x) => (x.loading && !x.hasBatch ? 'true' : null)}"
	>
		<p class="loading-text" ?hidden="${(x) => !(x.loading && !x.hasBatch)}">Reading…</p>
		<loam-empty-state
			message="Nothing to review"
			?hidden="${(x) => x.loading || x.hasItems}"
		></loam-empty-state>

		<div class="content" ?hidden="${(x) => !x.hasItems}">
			<header class="summary-bar">
				<p class="summary-text" data-ref="summary">${(x) => x.summaryText}</p>
				<button
					type="button"
					class="action"
					data-ref="recheck"
					@click="${(x) => x.handleRecheck()}"
				>
					Check again
				</button>
			</header>

			<div
				class="live-alert"
				role="alert"
				data-ref="alert"
				data-tone="${(x) => x.alertTone}"
				?hidden="${(x) => !x.alertText}"
			>
				${(x) => x.alertText}
			</div>
			<div class="live-status" role="status" data-ref="status">${(x) => x.statusText}</div>

			<section class="shared-section" aria-labelledby="shared-heading">
				<h3 id="shared-heading" class="section-heading">${(x) => x.sharedHeading}</h3>
				<div class="shared-fields" data-ref="sharedFields"></div>
			</section>

			<section class="items-section" aria-label="Items">
				<div class="items-toolbar">
					<label class="filter-toggle">
						<input
							type="checkbox"
							data-ref="diffFilter"
							:checked="${(x) => x.onlyDiffers}"
							@change="${(x, c) => x.handleFilterChange((c.event.target as HTMLInputElement).checked)}"
						/>
						<span>Show only those that differ</span>
					</label>
					<div class="diff-nav">
						<button
							type="button"
							class="action"
							data-ref="prevDiff"
							aria-keyshortcuts="Alt+ArrowUp"
							@click="${(x) => x.stepDiff(-1)}"
						>
							Previous that differs
						</button>
						<button
							type="button"
							class="action"
							data-ref="nextDiff"
							aria-keyshortcuts="Alt+ArrowDown"
							@click="${(x) => x.stepDiff(1)}"
						>
							Next that differs
						</button>
					</div>
				</div>

				<div class="workspace">
					<div class="list-column">
						<violet-listbox
							class="item-list"
							data-ref="listbox"
							multiple
							label="${(x) => x.listLabel}"
							aria-keyshortcuts="Alt+ArrowDown Alt+ArrowUp"
							@change="${(x, c) => x.handleListboxChange(c.event as CustomEvent<{ selectedValues?: string[] }>)}"
						></violet-listbox>
					</div>
					<div
						class="detail-pane"
						role="region"
						data-ref="detailPane"
						aria-label="${(x) => x.activeItemTitle}"
					></div>
				</div>
			</section>

			<section class="plan-section" aria-labelledby="plan-heading">
				<h3 id="plan-heading" class="section-heading">How they go</h3>
				<ol class="plan-list" data-ref="planList"></ol>
			</section>

			<footer class="actions-bar">
				<div class="primary-group">
					<button
						type="button"
						class="action primary"
						data-ref="primary"
						aria-disabled="${(x) => (x.primaryDisabled ? 'true' : null)}"
						aria-describedby="${(x) => (x.primaryNote ? 'primary-note' : null)}"
						@click="${(x) => x.handlePrimary()}"
					>
						${(x) => x.primaryLabel}
					</button>
					<span
						id="primary-note"
						class="primary-note"
						data-ref="primaryNote"
						data-invalid="${(x) => (x.primaryInvalid ? 'true' : null)}"
						>${(x) => x.primaryNote}</span
					>
				</div>
				<div class="secondary-group">
					<button
						type="button"
						class="action"
						data-ref="chooseAll"
						@click="${(x) => x.handleChooseAllReady()}"
					>
						Choose all ready
					</button>
					<button
						type="button"
						class="action"
						data-ref="clearChosen"
						@click="${(x) => x.handleClearChosen()}"
					>
						Clear
					</button>
					<button
						type="button"
						class="action"
						data-ref="stopAfter"
						?hidden="${(x) => !x.canStopAfter}"
						@click="${(x) => x.handleStopAfter()}"
					>
						${(x) => x.stopAfterLabel}
					</button>
					<button
						type="button"
						class="action"
						data-ref="withdraw"
						?hidden="${(x) => !x.canWithdraw}"
						@click="${(x) => x.handleWithdraw()}"
					>
						Withdraw
					</button>
					<button
						type="button"
						class="action"
						data-ref="continue"
						?hidden="${(x) => !x.canContinue}"
						@click="${(x) => x.handleContinue()}"
					>
						Continue
					</button>
				</div>
			</footer>
		</div>
	</section>
`;

function itemStateLabel(item: BatchItemV1, batch: BatchV1): string {
	const asOf = `as of ${formatTime(batch.readAt)}`;
	switch (item.state) {
		case 'done':
			return batch.irreversible ? batch.verbs.done : `${batch.verbs.done} · ${asOf}`;
		case 'ready':
			return `Ready · ${asOf}`;
		case 'unwritten':
			return `Unwritten · ${asOf}`;
		case 'sending':
			return `Sending · ${asOf}`;
		case 'failed':
			return `Failed · ${asOf}`;
		case 'unknown':
			return `Unknown · ${asOf}`;
	}
}

export class LoamBatchReview extends FASTElement {
	declare heading: string;
	declare batch: BatchV1 | null;
	declare loading: boolean;
	declare staleAt: number | null;
	declare blocked: string | null;
	declare previews: readonly BatchPreviewV1[];
	declare outcomes: readonly BatchOutcomeV1[];

	declare hasBatch: boolean;
	declare hasItems: boolean;
	declare onlyDiffers: boolean;
	declare summaryText: string;
	declare sharedHeading: string;
	declare listLabel: string;
	declare activeItemTitle: string;
	declare statusText: string;
	declare alertText: string;
	declare alertTone: BatchNoticeV1['tone'];
	declare primaryLabel: string;
	declare primaryNote: string;
	declare primaryInvalid: boolean;
	declare primaryDisabled: boolean;
	declare canStopAfter: boolean;
	declare stopAfterLabel: string;
	declare canWithdraw: boolean;
	declare canContinue: boolean;

	now: () => number = () => Date.now();

	readonly #ctrl: BatchReviewController;
	#activeId: number | string | null = null;
	#syncingListbox = false;
	#lastDetailKey: string | null = null;

	#activeWatch = {
		handleChange: () => this.#onListboxActiveChange(),
	};
	#keydownListener = (event: KeyboardEvent) => this.#onListboxKeydown(event);

	constructor() {
		super();
		this.#ctrl = new BatchReviewController({
			emit: (name, detail) => this.#emit(name, detail),
			onChange: () => this.#renderAll(),
			now: () => this.now(),
		});
		this.heading = 'Review batch';
		this.batch = null;
		this.loading = false;
		this.staleAt = null;
		this.blocked = null;
		this.previews = [];
		this.outcomes = [];
		this.hasBatch = false;
		this.hasItems = false;
		this.onlyDiffers = false;
		this.summaryText = '';
		this.sharedHeading = 'Shared';
		this.listLabel = 'Items';
		this.activeItemTitle = 'Item details';
		this.statusText = '';
		this.alertText = '';
		this.alertTone = 'danger';
		this.primaryLabel = 'Send';
		this.primaryNote = '';
		this.primaryInvalid = false;
		this.primaryDisabled = true;
		this.canStopAfter = false;
		this.stopAfterLabel = 'Stop after this send';
		this.canWithdraw = false;
		this.canContinue = false;
	}

	get phase(): BatchReviewPhase {
		return this.#ctrl.phase;
	}

	get chosenIds(): (number | string)[] {
		return this.#ctrl.orderedChosenIds();
	}

	override connectedCallback(): void {
		super.connectedCallback();
		const listbox = this.#listbox();
		if (listbox) {
			Observable.getNotifier(listbox).subscribe(this.#activeWatch, 'activeValue');
			listbox.addEventListener('keydown', this.#keydownListener, { capture: true });
		}
		this.#renderAll();
	}

	override disconnectedCallback(): void {
		const listbox = this.#listbox();
		if (listbox) {
			Observable.getNotifier(listbox).unsubscribe(this.#activeWatch, 'activeValue');
			listbox.removeEventListener('keydown', this.#keydownListener, { capture: true });
		}
		this.#ctrl.dispose();
		super.disconnectedCallback();
	}

	#listbox(): ListboxHost | null {
		return (this.shadowRoot?.querySelector('[data-ref="listbox"]') as ListboxHost | null) ?? null;
	}

	loadingChanged(): void {
		this.#ctrl.setLoading(this.loading);
	}

	batchChanged(_prev: BatchV1 | null, next: BatchV1 | null): void {
		const prevCopy = this.#ctrl.batch?.copy;
		if (this.#ctrl.setBatch(next) && next?.copy !== prevCopy) {
			this.#activeId = null;
			this.#lastDetailKey = null;
		}
	}

	staleAtChanged(): void {
		this.#ctrl.setStaleAt(this.staleAt);
	}

	blockedChanged(): void {
		this.#ctrl.setBlocked(this.blocked);
	}

	previewsChanged(): void {
		this.#ctrl.setPreviews(this.previews);
	}

	outcomesChanged(): void {
		this.#ctrl.setOutcomes(this.outcomes);
	}

	async handlePrimary(): Promise<void> {
		await this.#ctrl.start();
	}

	handleRecheck(): void {
		this.#ctrl.recheck();
	}

	handleChooseAllReady(): void {
		this.#ctrl.chooseAllReady();
	}

	handleClearChosen(): void {
		this.#ctrl.clearChosen();
	}

	handleStopAfter(): void {
		this.#ctrl.stopAfter();
	}

	handleWithdraw(): void {
		this.#ctrl.withdraw();
	}

	async handleContinue(): Promise<void> {
		await this.#ctrl.continuePlan();
	}

	handleFilterChange(checked: boolean): void {
		this.onlyDiffers = checked;
		this.#renderList();
		this.#renderDetail();
	}

	stepDiff(direction: 1 | -1): void {
		const visible = this.#visibleItems();
		const diffItems = visible.filter((item) => item.differs);
		if (diffItems.length === 0) {
			this.#ctrl.statusText = 'No items differ from shared text.';
			this.statusText = this.#ctrl.statusText;
			return;
		}
		const currentIndex = visible.findIndex((item) => item.id === this.#activeId);
		let next: BatchItemV1 | undefined;
		if (direction > 0) {
			next = visible.slice(currentIndex + 1).find((item) => item.differs) ?? diffItems[0];
		} else {
			for (let i = currentIndex - 1; i >= 0; i -= 1) {
				if (visible[i]?.differs) {
					next = visible[i];
					break;
				}
			}
			next ??= diffItems.at(-1);
		}
		if (!next) return;
		this.#activeId = next.id;
		const listbox = this.#listbox();
		if (listbox) {
			listbox.activeValue = String(next.id);
			this.#syncActiveAttribute();
		}
		this.#renderDetail();
	}

	handleListboxChange(event: CustomEvent<{ selectedValues?: string[] }>): void {
		event.stopPropagation();
		const batch = this.#ctrl.batch;
		if (this.#syncingListbox || !batch) return;
		const selectedStrings = new Set(
			event.detail?.selectedValues ?? this.#listbox()?.selectedValues ?? []
		);
		const byStringId = new Map<string, BatchItemV1>();
		for (const item of batch.items) byStringId.set(String(item.id), item);

		const locked = this.#ctrl.phase === 'running' || this.#ctrl.phase === 'waiting';
		let rejectedWhy: string | null = null;
		const nextChosen = new Set<number | string>();
		const visibleIds = new Set(this.#visibleItems().map((it) => String(it.id)));
		for (const id of this.#ctrl.chosen) {
			if (!visibleIds.has(String(id))) nextChosen.add(id);
		}

		for (const strId of selectedStrings) {
			const item = byStringId.get(strId);
			if (!item) continue;
			if (!item.choosable) {
				rejectedWhy = item.why ?? `Cannot choose ${item.title.text}.`;
				continue;
			}
			if (locked && !this.#ctrl.chosen.has(item.id)) {
				rejectedWhy = `Cannot add ${batch.verbs.items} while a ${batch.verbs.act.toLowerCase()} is running.`;
				continue;
			}
			nextChosen.add(item.id);
		}

		this.#ctrl.chosen = nextChosen;
		if (rejectedWhy) {
			this.#ctrl.statusText = rejectedWhy;
		}
		this.#syncListboxSelection();
		this.#emit('batch-review-choose', {
			copy: batch.copy,
			ids: this.#ctrl.orderedChosenIds(),
		});
		this.#updateViewModel();
		this.#renderPlan();
	}

	#onListboxActiveChange(): void {
		const listbox = this.#listbox();
		const batch = this.#ctrl.batch;
		if (!listbox || !batch) return;
		const activeStr = listbox.activeValue;
		if (!activeStr) return;
		const match = batch.items.find((item) => String(item.id) === activeStr);
		if (match && match.id !== this.#activeId) {
			this.#activeId = match.id;
			this.#renderDetail();
		}
		this.#syncActiveAttribute();
	}

	#onListboxKeydown(event: KeyboardEvent): void {
		if (event.altKey && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
			event.preventDefault();
			event.stopPropagation();
			this.stepDiff(event.key === 'ArrowDown' ? 1 : -1);
		}
	}

	#emit(name: string, detail: Record<string, unknown>): void {
		this.dispatchEvent(
			new CustomEvent(name, {
				detail,
				bubbles: true,
				composed: true,
			})
		);
	}

	#visibleItems(): BatchItemV1[] {
		const batch = this.#ctrl.batch;
		if (!batch) return [];
		const sorted = [...batch.items].sort((a, b) => a.order - b.order);
		return this.onlyDiffers ? sorted.filter((item) => item.differs) : sorted;
	}

	#renderAll(): void {
		this.#updateViewModel();
		if (!this.isConnected) return;
		this.#renderShared();
		this.#renderList();
		this.#renderDetail();
		this.#renderPlan();
	}

	#updateViewModel(): void {
		const batch = this.#ctrl.batch;
		this.hasBatch = batch !== null;
		this.hasItems = batch !== null && batch.items.length > 0;
		this.statusText = this.#ctrl.statusText;
		this.alertText = this.#ctrl.alertText;
		this.alertTone = this.#ctrl.alertTone;

		if (!batch) {
			this.summaryText = '';
			this.primaryDisabled = true;
			this.primaryInvalid = false;
			this.canStopAfter = false;
			this.canWithdraw = false;
			this.canContinue = false;
			return;
		}

		const verbs = batch.verbs;
		const total = batch.items.length;
		const readyCount = batch.items.filter((it) => it.state === 'ready').length;
		const differsCount = batch.items.filter((it) => it.differs).length;
		const doneCount = batch.items.filter((it) => it.state === 'done').length;
		const doneLower = verbs.done.toLowerCase();
		const actLower = verbs.act.toLowerCase();
		const asOf = `as of ${formatTime(batch.readAt)}`;
		const staleSuffix =
			this.#ctrl.staleAt !== null ? ` · Couldn't refresh at ${formatTime(this.#ctrl.staleAt)}` : '';

		if (doneCount === total && total > 0) {
			this.summaryText = `All ${total} ${doneLower} · ${asOf}${staleSuffix}`;
		} else if (doneCount > 0) {
			this.summaryText = `${doneCount} of ${total} ${doneLower} · ${readyCount} ready · ${differsCount} differ from your shared text · ${asOf}${staleSuffix}`;
		} else {
			this.summaryText = `${readyCount} of ${total} ready · ${differsCount} differ from your shared text · ${doneCount} ${doneLower} · ${asOf}${staleSuffix}`;
		}

		this.sharedHeading = `Shared by every ${verbs.item}`;
		this.listLabel = `${verbs.items} to review`;
		this.stopAfterLabel = `Stop after this ${actLower}`;

		const chosen = this.#ctrl.orderedChosenIds();
		const chosenCount = chosen.length;
		const itemWord = chosenCount === 1 ? verbs.item : verbs.items;
		this.primaryLabel =
			this.#ctrl.hadPartProgress ||
			this.#ctrl.phase === 'partly-done' ||
			this.#ctrl.phase === 'declined'
				? `${verbs.act} the remaining ${chosenCount}`
				: `${verbs.act} ${chosenCount} ${itemWord}`;

		this.primaryDisabled = this.#ctrl.primaryDisabled;
		this.primaryInvalid = false;
		if (this.#ctrl.blocked) {
			this.primaryNote = this.#ctrl.blocked;
		} else if (this.#ctrl.phase === 'invalid' && this.#ctrl.invalidReason) {
			this.primaryNote = this.#ctrl.invalidReason;
			this.primaryInvalid = true;
		} else if (
			this.#ctrl.inDeclineWindow &&
			this.#ctrl.declinedAt !== null &&
			this.#ctrl.declinedUntil !== null
		) {
			this.primaryNote = `You declined this ${actLower} at ${formatTime(this.#ctrl.declinedAt)}. You can ${actLower} the rest from ${formatTime(this.#ctrl.declinedUntil)}`;
		} else if (this.#ctrl.phase === 'running' || this.#ctrl.phase === 'waiting') {
			this.primaryNote =
				this.#ctrl.phase === 'waiting' ? 'Waiting for your answer in Loam' : `Running ${actLower}…`;
		} else if (chosenCount === 0) {
			this.primaryNote = `Choose at least one ${verbs.item} to ${actLower}`;
		} else {
			const est = estimatePartCount(batch.ceiling, doneCount, chosenCount);
			this.primaryNote =
				batch.ceiling !== null && est > 1
					? `in about ${est} ${actLower}s; Loam asks you to confirm each`
					: '';
		}

		this.canStopAfter = this.#ctrl.phase === 'running' && !this.#ctrl.stopAfterCurrent;
		this.canWithdraw = this.#ctrl.phase === 'waiting' && this.#ctrl.waiting !== null;
		this.canContinue =
			this.#ctrl.phase === 'paused' && !this.#ctrl.blocked && this.#ctrl.pauseReason === 'busy';
	}

	#renderShared(): void {
		const container = this.shadowRoot?.querySelector('[data-ref="sharedFields"]');
		const batch = this.#ctrl.batch;
		if (!container || !batch) return;
		container.textContent = '';
		for (const field of batch.shared) {
			container.append(this.#makeFieldElement(field));
		}
	}

	#makeFieldElement(field: BatchFieldV1): HTMLElement {
		const block = document.createElement('div');
		block.className = 'field-block';
		const head = document.createElement('div');
		head.className = 'field-head';
		const label = document.createElement('span');
		label.className = 'field-label';
		label.textContent = field.label;
		const source = document.createElement('span');
		source.className = 'field-source';
		source.textContent = field.source;
		head.append(label, source);
		const text = document.createElement('p');
		text.className = 'field-text';
		text.setAttribute('dir', 'auto');
		text.textContent = field.text;
		block.append(head, text);
		return block;
	}

	#renderList(): void {
		const listbox = this.#listbox();
		const batch = this.#ctrl.batch;
		if (!listbox || !batch) return;

		const visible = this.#visibleItems();
		const nextIds = visible.map((item) => String(item.id));
		const nextIdSet = new Set(nextIds);

		const existing = new Map<string, HTMLElement & { value: string; selected: boolean }>();
		const prevOrder: string[] = [];
		for (const child of Array.from(listbox.children)) {
			const id = child.getAttribute('data-id');
			if (id !== null) {
				existing.set(id, child as HTMLElement & { value: string; selected: boolean });
				prevOrder.push(id);
			}
		}

		const control = listbox.shadowRoot?.querySelector('[part="control"]') as HTMLElement | null;
		const hadFocus =
			this.shadowRoot?.activeElement === listbox ||
			(control !== null && listbox.shadowRoot?.activeElement === control);

		const prevActiveStr = this.#activeId !== null ? String(this.#activeId) : null;
		let activeLeft = false;
		let neighbourId: string | null = null;
		if (prevActiveStr !== null && !nextIdSet.has(prevActiveStr)) {
			activeLeft = true;
			const oldIdx = prevOrder.indexOf(prevActiveStr);
			for (let i = oldIdx + 1; i < prevOrder.length; i += 1) {
				const candidate = prevOrder[i] as string;
				if (nextIdSet.has(candidate)) {
					neighbourId = candidate;
					break;
				}
			}
			if (neighbourId === null) {
				for (let i = oldIdx - 1; i >= 0; i -= 1) {
					const candidate = prevOrder[i] as string;
					if (nextIdSet.has(candidate)) {
						neighbourId = candidate;
						break;
					}
				}
			}
		}

		for (const [id, node] of existing) {
			if (!nextIdSet.has(id)) {
				node.remove();
				existing.delete(id);
			}
		}

		const moveBefore = (
			listbox as unknown as { moveBefore?: (node: Node, ref: Node | null) => void }
		).moveBefore;
		let cursor: ChildNode | null = listbox.firstChild;

		for (const item of visible) {
			const strId = String(item.id);
			let opt = existing.get(strId);
			if (!opt) {
				opt = document.createElement('violet-option') as HTMLElement & {
					value: string;
					selected: boolean;
				};
				opt.setAttribute('data-id', strId);
				opt.value = strId;
				opt.setAttribute('value', strId);
				this.#buildOptionContent(opt);
			}
			this.#updateOptionContent(opt, item, batch);

			if (opt !== cursor) {
				if (opt.parentNode === listbox && typeof moveBefore === 'function') {
					moveBefore.call(listbox, opt, cursor);
				} else {
					listbox.insertBefore(opt, cursor);
				}
			} else {
				cursor = cursor.nextSibling;
			}
		}

		if (visible.length === 0) {
			this.#activeId = null;
		} else if (activeLeft) {
			const targetStr = neighbourId ?? nextIds[0] ?? null;
			const targetItem = visible.find((it) => String(it.id) === targetStr) ?? visible[0];
			this.#activeId = targetItem ? targetItem.id : null;
			if (targetItem) {
				this.#ctrl.statusText = `Item left the list; moved focus to ${targetItem.title.text}`;
				this.statusText = this.#ctrl.statusText;
			}
		} else if (this.#activeId === null || !nextIdSet.has(String(this.#activeId))) {
			this.#activeId = visible[0]?.id ?? null;
		}

		this.#syncListboxSelection();
		if (this.#activeId !== null) {
			listbox.activeValue = String(this.#activeId);
		}
		this.#syncActiveAttribute();

		if (hadFocus && control && listbox.shadowRoot?.activeElement !== control) {
			control.focus();
		}
		void Updates.next().then(() => this.#syncActiveAttribute());
	}

	#buildOptionContent(opt: HTMLElement): void {
		const inner = document.createElement('div');
		inner.className = 'row-inner';
		const check = document.createElement('span');
		check.className = 'row-check';
		check.setAttribute('aria-hidden', 'true');
		const main = document.createElement('div');
		main.className = 'row-main';
		const title = document.createElement('span');
		title.className = 'row-title';
		title.setAttribute('dir', 'auto');
		const diff = document.createElement('span');
		diff.className = 'row-meta row-diff';
		const writer = document.createElement('span');
		writer.className = 'row-meta row-writer';
		const warning = document.createElement('span');
		warning.className = 'row-warning';
		const state = document.createElement('span');
		state.className = 'row-meta row-state';
		main.append(title, diff, writer, warning, state);
		inner.append(check, main);
		opt.append(inner);
	}

	#updateOptionContent(
		opt: HTMLElement & { selected: boolean },
		item: BatchItemV1,
		batch: BatchV1
	): void {
		const isChosen = this.#ctrl.chosen.has(item.id) && item.choosable;
		if (opt.getAttribute('label') !== item.title.text) {
			opt.setAttribute('label', item.title.text);
		}
		const check = opt.querySelector('.row-check') as HTMLElement | null;
		if (check) {
			check.setAttribute('data-checked', String(isChosen));
			check.setAttribute('data-choosable', String(item.choosable));
			check.textContent = isChosen ? '✓' : item.choosable ? '' : '–';
		}
		const title = opt.querySelector('.row-title');
		if (title) title.textContent = item.title.text;
		const diff = opt.querySelector('.row-diff');
		if (diff) diff.textContent = item.differs ? 'Differs' : 'Same as shared text';
		const writer = opt.querySelector('.row-writer') as HTMLElement | null;
		if (writer) {
			writer.textContent = item.writer ? `by ${item.writer}` : '';
			writer.hidden = !item.writer;
		}
		const warning = opt.querySelector('.row-warning') as HTMLElement | null;
		if (warning) {
			warning.textContent = item.warning ?? '';
			warning.hidden = !item.warning;
		}
		const state = opt.querySelector('.row-state');
		if (state) state.textContent = itemStateLabel(item, batch);
	}

	#syncListboxSelection(): void {
		const listbox = this.#listbox();
		if (!listbox) return;
		this.#syncingListbox = true;
		try {
			const selected: string[] = [];
			for (const child of Array.from(listbox.children)) {
				const opt = child as HTMLElement & { value: string; selected: boolean };
				const id = opt.getAttribute('data-id');
				if (id === null) continue;
				const item = this.#ctrl.batch?.items.find((it) => String(it.id) === id);
				const isChosen = Boolean(item?.choosable && this.#ctrl.chosen.has(item.id));
				opt.selected = isChosen;
				if (isChosen) selected.push(id);
				const check = opt.querySelector('.row-check');
				if (check) {
					check.setAttribute('data-checked', String(isChosen));
					check.textContent = isChosen ? '✓' : item?.choosable ? '' : '–';
				}
			}
			listbox.selectedValues = selected;
		} finally {
			this.#syncingListbox = false;
		}
	}

	#syncActiveAttribute(): void {
		const listbox = this.#listbox();
		if (!listbox) return;
		const activeVal =
			listbox.activeValue || (this.#activeId !== null ? String(this.#activeId) : '');
		for (const child of Array.from(listbox.children)) {
			const opt = child as HTMLElement;
			opt.toggleAttribute('data-active', opt.getAttribute('data-id') === activeVal);
		}
	}

	#renderDetail(): void {
		const pane = this.shadowRoot?.querySelector('[data-ref="detailPane"]');
		const batch = this.#ctrl.batch;
		if (!pane || !batch) return;

		const visible = this.#visibleItems();
		const active = visible.find((item) => item.id === this.#activeId) ?? visible[0] ?? null;
		const compareField =
			active?.differs && !active.before?.length
				? findCompareField(batch.shared, active.compareTo)
				: undefined;
		const detailKey = active
			? JSON.stringify({
					copy: batch.copy,
					itemWord: batch.verbs.item,
					stateLabel: itemStateLabel(active, batch),
					item: active,
					compareText: compareField?.text ?? null,
				})
			: `empty:${String(this.onlyDiffers)}`;

		if (detailKey === this.#lastDetailKey) {
			return;
		}
		this.#lastDetailKey = detailKey;

		const activeEl = this.shadowRoot?.activeElement as HTMLElement | null;
		const focusedAction =
			activeEl && pane.contains(activeEl) ? activeEl.getAttribute('data-detail-action') : null;

		pane.textContent = '';

		if (!active) {
			this.activeItemTitle = 'Item details';
			const empty = document.createElement('p');
			empty.className = 'detail-meta';
			empty.textContent = this.onlyDiffers
				? 'No items differ from shared text.'
				: 'No item selected.';
			pane.append(empty);
			return;
		}
		this.#activeId = active.id;
		this.activeItemTitle = active.title.text;

		const header = document.createElement('div');
		header.className = 'detail-header';
		const titleWrap = document.createElement('div');
		const h4 = document.createElement('h4');
		h4.className = 'detail-title';
		h4.setAttribute('dir', 'auto');
		h4.textContent = active.title.text;
		const meta = document.createElement('p');
		meta.className = 'detail-meta';
		const parts = [
			itemStateLabel(active, batch),
			active.differs ? 'Differs' : 'Same as shared text',
		];
		if (active.writer) parts.push(`Writer: ${active.writer}`);
		meta.textContent = parts.join(' · ');
		titleWrap.append(h4, meta);
		header.append(titleWrap);

		const actions = document.createElement('div');
		actions.className = 'detail-actions';
		if (active.state === 'ready' || active.state === 'unwritten' || active.state === 'failed') {
			const editBtn = document.createElement('button');
			editBtn.type = 'button';
			editBtn.className = 'action';
			editBtn.setAttribute('data-detail-action', 'edit');
			editBtn.textContent = 'Edit';
			editBtn.addEventListener('click', () => {
				this.#emit('batch-review-edit', { copy: batch.copy, id: active.id });
			});
			actions.append(editBtn);
		}
		if (active.state === 'unknown') {
			const settleBtn = document.createElement('button');
			settleBtn.type = 'button';
			settleBtn.className = 'action';
			settleBtn.setAttribute('data-detail-action', 'settle');
			settleBtn.textContent = 'Settle';
			settleBtn.addEventListener('click', () => {
				this.#emit('batch-review-settle', { copy: batch.copy, id: active.id });
			});
			actions.append(settleBtn);
		}
		if (actions.childElementCount > 0) header.append(actions);
		pane.append(header);

		if (active.warning) {
			const warn = document.createElement('p');
			warn.className = 'detail-warning';
			warn.textContent = active.warning;
			pane.append(warn);
		}
		if (active.state === 'failed') {
			const retryNote = document.createElement('p');
			retryNote.className = 'detail-meta';
			retryNote.textContent = `Choose this ${batch.verbs.item} to try again`;
			pane.append(retryNote);
		} else if (!active.choosable && active.why) {
			const whyNote = document.createElement('p');
			whyNote.className = 'detail-meta';
			whyNote.textContent = active.why;
			pane.append(whyNote);
		}

		if (active.before && active.before.length > 0) {
			const split = document.createElement('div');
			split.className = 'before-after';
			const nowCol = document.createElement('div');
			nowCol.className = 'before-after-col';
			const nowHeading = document.createElement('h5');
			nowHeading.className = 'col-heading';
			nowHeading.textContent = 'Now';
			nowCol.append(nowHeading);
			for (const field of active.before) nowCol.append(this.#makeFieldElement(field));

			const afterCol = document.createElement('div');
			afterCol.className = 'before-after-col';
			const afterHeading = document.createElement('h5');
			afterHeading.className = 'col-heading';
			afterHeading.textContent = 'After';
			afterCol.append(afterHeading);
			for (const field of active.fields) afterCol.append(this.#makeFieldElement(field));

			split.append(nowCol, afterCol);
			pane.append(split);
		} else {
			const targetKey =
				compareField && active.fields.some((f) => f.key === compareField.key)
					? compareField.key
					: compareField
						? active.fields.find((f) => f.lines === 'body')?.key
						: undefined;

			for (const field of active.fields) {
				if (compareField && field.key === targetKey) {
					pane.append(this.#makeDiffFieldElement(field, compareField.text));
				} else {
					pane.append(this.#makeFieldElement(field));
				}
			}
		}

		if (active.facts && active.facts.length > 0) {
			const facts = document.createElement('div');
			facts.className = 'facts-list';
			for (const fact of active.facts) {
				facts.append(this.#makeFieldElement(fact));
			}
			pane.append(facts);
		}

		if (focusedAction) {
			const restored = pane.querySelector(
				`[data-detail-action="${focusedAction}"]`
			) as HTMLElement | null;
			restored?.focus();
		}
	}

	#makeDiffFieldElement(field: BatchFieldV1, baseText: string): HTMLElement {
		const block = document.createElement('div');
		block.className = 'field-block';
		const head = document.createElement('div');
		head.className = 'field-head';
		const label = document.createElement('span');
		label.className = 'field-label';
		label.textContent = field.label;
		const source = document.createElement('span');
		source.className = 'field-source';
		source.textContent = field.source;
		head.append(label, source);
		block.append(head);

		const diff = computeWordDiff(baseText, field.text);
		if (!diff.marked) {
			const note = document.createElement('p');
			note.className = 'diff-note';
			note.textContent =
				diff.reason === 'too-large'
					? 'Showing the whole text unmarked (past 48 KiB).'
					: diff.reason === 'too-complex'
						? 'Showing the whole text unmarked (too many differences to mark inline).'
						: 'Showing the whole text unmarked (most of the text differs).';
			const text = document.createElement('p');
			text.className = 'field-text';
			text.setAttribute('dir', 'auto');
			text.textContent = field.text;
			block.append(note, text);
			return block;
		}

		const text = document.createElement('p');
		text.className = 'field-text';
		text.setAttribute('dir', 'auto');
		for (const span of diff.spans) {
			if (span.kind === 'same') {
				text.append(document.createTextNode(span.text));
			} else if (span.kind === 'add') {
				const ins = document.createElement('ins');
				ins.className = 'diff-add';
				const sr = document.createElement('span');
				sr.className = 'sr-only';
				sr.textContent = 'added ';
				ins.append(sr, document.createTextNode(span.text));
				text.append(ins);
			} else {
				const del = document.createElement('del');
				del.className = 'diff-del';
				const sr = document.createElement('span');
				sr.className = 'sr-only';
				sr.textContent = 'removed ';
				del.append(sr, document.createTextNode(span.text));
				text.append(del);
			}
		}
		block.append(text);
		return block;
	}

	#renderPlan(): void {
		const list = this.shadowRoot?.querySelector('[data-ref="planList"]');
		const batch = this.#ctrl.batch;
		if (!list || !batch) return;
		list.textContent = '';

		const verbs = batch.verbs;
		const doneLower = verbs.done.toLowerCase();

		for (const part of this.#ctrl.parts) {
			const li = document.createElement('li');
			const countText =
				part.ids.length === 1 ? `1 ${verbs.item}` : `${part.ids.length} ${verbs.items}`;
			const statusLabel =
				part.status === 'done'
					? doneLower
					: part.status === 'asking'
						? 'asking in Loam'
						: part.status === 'previewing'
							? 'checking preview'
							: part.status === 'waiting'
								? 'waiting in Loam'
								: part.status;
			li.textContent = `${verbs.act} ${part.part} · ${countText} · ${statusLabel}`;
			list.append(li);
		}

		const remaining = this.#ctrl.orderedChosenIds();
		if (remaining.length > 0) {
			const doneCount = batch.items.filter((it) => it.state === 'done').length;
			const nextSize = planPartSize(batch.ceiling, doneCount, remaining.length);
			const totalParts = estimatePartCount(batch.ceiling, doneCount, remaining.length);
			const nextPartNum = this.#ctrl.nextPartNumber;
			const li = document.createElement('li');
			const countText = nextSize === 1 ? `1 ${verbs.item}` : `${nextSize} ${verbs.items}`;
			li.textContent = `${verbs.act} ${nextPartNum} · ${countText} · planned`;
			list.append(li);

			if (totalParts > 1) {
				const more = document.createElement('li');
				more.textContent = `Then about ${totalParts - 1} more`;
				list.append(more);
			}
		} else if (this.#ctrl.parts.length === 0) {
			const li = document.createElement('li');
			li.textContent = `No ${verbs.items} chosen.`;
			list.append(li);
		}
	}
}

attr(LoamBatchReview.prototype, 'heading');
observable(LoamBatchReview.prototype, 'batch');
observable(LoamBatchReview.prototype, 'loading');
observable(LoamBatchReview.prototype, 'staleAt');
observable(LoamBatchReview.prototype, 'blocked');
observable(LoamBatchReview.prototype, 'previews');
observable(LoamBatchReview.prototype, 'outcomes');
observable(LoamBatchReview.prototype, 'hasBatch');
observable(LoamBatchReview.prototype, 'hasItems');
observable(LoamBatchReview.prototype, 'onlyDiffers');
observable(LoamBatchReview.prototype, 'summaryText');
observable(LoamBatchReview.prototype, 'sharedHeading');
observable(LoamBatchReview.prototype, 'listLabel');
observable(LoamBatchReview.prototype, 'activeItemTitle');
observable(LoamBatchReview.prototype, 'statusText');
observable(LoamBatchReview.prototype, 'alertText');
observable(LoamBatchReview.prototype, 'alertTone');
observable(LoamBatchReview.prototype, 'primaryLabel');
observable(LoamBatchReview.prototype, 'primaryNote');
observable(LoamBatchReview.prototype, 'primaryInvalid');
observable(LoamBatchReview.prototype, 'primaryDisabled');
observable(LoamBatchReview.prototype, 'canStopAfter');
observable(LoamBatchReview.prototype, 'stopAfterLabel');
observable(LoamBatchReview.prototype, 'canWithdraw');
observable(LoamBatchReview.prototype, 'canContinue');

export const batchReviewDefinition = {
	name: 'loam-batch-review',
	template,
	styles,
} as const;

/** Defined once, globally, where the kit finds its definition for an app's registry (phase 1, 5.4). */
export const defined: Promise<unknown> = customElements.get(batchReviewDefinition.name)
	? Promise.resolve()
	: Promise.resolve(LoamBatchReview.define(batchReviewDefinition));
