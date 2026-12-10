/**
 * @fileoverview `loam-task-panel` (Mail step F8e, spec §9.1 & §11): the shell's background tasks
 * panel, loaded lazily on first open so first paint is untouched. Lists the person's tasks newest
 * first with app title, command title, starter, plain-text `statusMessage` (never HTML), elapsed
 * time, state badge, Cancel wired to `task-cancel`, finished result while retained by the instance,
 * and unreadable state claiming no outcome with a link to its `task_state` command.
 *
 * Uses semantic Violet tokens only (`lint:tokens`), supports light/dark/high-contrast, both
 * densities, `forced-colors` and `prefers-reduced-motion`, and reconciles rows by task id via DOM
 * API so focus survives polling updates without importing FAST's `repeat`.
 */

import { css, FASTElement, html, observable, ref, Updates, when } from '@lushly-dev/fast-element';
import { actionButton } from '../apps/action-styles.js';
import { deepActiveElement } from '../elements/events.js';
import { trapTab } from '../elements/focus.js';
import type { LoamShell } from '../elements/shell.js';
import type { LoamTitlebar } from '../elements/titlebar.js';
import {
	formatElapsed,
	formatStartedBy,
	formatTaskResult,
	getTasksController,
	isFinishedTaskState,
	isRunningTaskState,
	type KernelTaskState,
	stateLabelOf,
	type TaskRecordV1,
	type TaskResultCacheEntry,
	type TasksController,
	watchTasks,
} from './task-watcher.js';

export { formatElapsed, formatStartedBy, stateLabelOf };

const ELEMENT = 'loam-task-panel';
const STATUS_MESSAGE_MAX = 256;

/** Semantic tone key for a task badge, used as `data-tone` attribute. */
function badgeToneOf(
	state: KernelTaskState
): 'accent' | 'success' | 'danger' | 'warning' | 'neutral' {
	switch (state) {
		case 'starting':
		case 'working':
			return 'accent';
		case 'completed':
			return 'success';
		case 'failed':
			return 'danger';
		case 'input_required':
		case 'unreadable':
			return 'warning';
		case 'cancelled':
			return 'neutral';
	}
}

const elapsedTextOf = (task: TaskRecordV1, now: number): string => {
	if (isRunningTaskState(task.state)) return `Running ${formatElapsed(now - task.createdAt)}`;
	if (isFinishedTaskState(task.state)) {
		const end = task.finishedAt ?? task.lastReadAt;
		return `Ran ${formatElapsed(end - task.createdAt)}`;
	}
	return `Last read ${formatElapsed(now - task.lastReadAt)} ago`;
};

const template = html<LoamTasksPanel>`
	<dialog
		${ref('dialog')}
		aria-labelledby="task-panel-heading"
		aria-modal="true"
		aria-busy="${(x) => (x.loading ? 'true' : null)}"
		@cancel="${(x, c) => x.handleCancel(c.event)}"
		@close="${(x) => x.handleClose()}"
		@keydown="${(x, c) => x.handleKeydown(c.event as KeyboardEvent)}"
		@click="${(x, c) => x.handleBackdropClick(c.event as MouseEvent)}"
	>
		<div class="surface">
			<div class="header">
				<h2 id="task-panel-heading" class="title" tabindex="-1">Background tasks</h2>
				<button
					class="action refresh"
					type="button"
					aria-disabled="${(x) => (x.loading ? 'true' : null)}"
					@click="${(x) => x.handleRefresh()}"
				>
					Refresh
				</button>
				<button
					${ref('closeButton')}
					class="action close"
					type="button"
					aria-label="Close background tasks"
					title="Close background tasks"
					@click="${(x) => x.close(true)}"
				>
					Close
				</button>
			</div>
			<div class="body">
				<p class="live" role="status" aria-live="polite">${(x) => x.announcement}</p>
				${when(
					(x) => x.error !== null,
					html<LoamTasksPanel>`<p class="error" role="alert">${(x) => x.error}</p>`
				)}
				<p class="empty" ?hidden="${(x) => x.hasTasks || !x.loading}">
					Loading…
				</p>
				<p class="empty" ?hidden="${(x) => x.hasTasks || x.loading}">
					No background tasks.
				</p>
				<ul ${ref('list')} class="task-list" aria-label="Background tasks" ?hidden="${(x) => !x.hasTasks}"></ul>
			</div>
		</div>
	</dialog>
`;

const styles = [
	actionButton,
	css`
	:host {
		display: contents;
	}
	[hidden] {
		display: none !important;
	}
	dialog {
		box-sizing: border-box;
		position: fixed;
		inset-block: var(--violet-space-layout-page);
		inset-inline-start: auto;
		inset-inline-end: var(--violet-space-layout-page);
		margin: 0;
		padding: 0;
		inline-size: min(85vw, var(--violet-shell-size-drawer-max));
		max-block-size: calc(100dvh - var(--violet-space-layout-page) * 2);
		border: 1px solid var(--violet-color-border-subtle);
		border-radius: var(--violet-radius-floating);
		background: var(--violet-color-surface-floating);
		box-shadow: var(--violet-shadow-floating);
		color: var(--violet-color-text-primary);
		font-family: var(--violet-font-family-body);
		opacity: 0;
		transition:
			opacity var(--violet-duration-fast) var(--violet-easing-standard),
			display var(--violet-duration-fast) var(--violet-easing-standard) allow-discrete,
			overlay var(--violet-duration-fast) var(--violet-easing-standard) allow-discrete;
	}
	dialog[open] {
		display: flex;
		flex-direction: column;
		opacity: 1;
		transition:
			opacity var(--violet-duration-base) var(--violet-easing-emphasized),
			display var(--violet-duration-base) var(--violet-easing-emphasized) allow-discrete,
			overlay var(--violet-duration-base) var(--violet-easing-emphasized) allow-discrete;
	}
	@starting-style {
		dialog[open] {
			opacity: 0;
		}
	}
	dialog::backdrop {
		background: color-mix(in srgb, var(--violet-color-surface-page) 60%, transparent);
	}
	.surface {
		display: flex;
		flex-direction: column;
		min-block-size: 0;
		block-size: 100%;
	}
	.header {
		display: flex;
		align-items: center;
		gap: var(--violet-space-inline-tight);
		padding-block: var(--violet-space-stack-group);
		padding-inline: var(--violet-space-layout-panel);
		border-block-end: 1px solid var(--violet-color-border-subtle);
	}
	.title {
		flex: 1;
		margin: 0;
		min-inline-size: 0;
		font-family: var(--violet-font-family-heading);
		font-size: var(--violet-type-heading-section-size);
		line-height: var(--violet-type-heading-section-line);
		font-weight: var(--violet-type-heading-section-weight);
		color: var(--violet-color-text-primary);
	}
	.title:focus-visible {
		outline: var(--violet-shell-size-focus) solid var(--violet-color-focus-ring);
		outline-offset: var(--violet-space-inline-hairline);
	}
	.body {
		flex: 1;
		min-block-size: 0;
		overflow: auto;
		padding: var(--violet-space-layout-panel);
		display: flex;
		flex-direction: column;
		gap: var(--violet-space-stack-group);
	}
	.live:empty {
		display: none;
	}
	.live,
	.empty,
	.hint {
		margin: 0;
		color: var(--violet-color-text-secondary);
		font-size: var(--violet-type-body-size);
		line-height: var(--violet-type-body-line);
		font-weight: var(--violet-type-body-weight);
	}
	.error {
		margin: 0;
		color: var(--violet-color-state-danger-text);
		font-size: var(--violet-type-body-size);
		line-height: var(--violet-type-body-line);
		font-weight: var(--violet-weight-semibold);
	}
	.task-list {
		display: flex;
		flex-direction: column;
		gap: var(--violet-space-stack-group);
		margin: 0;
		padding: 0;
		list-style: none;
	}
	.task-card {
		display: flex;
		flex-direction: column;
		gap: var(--violet-space-stack-tight);
		padding: var(--violet-space-layout-panel);
		border: 1px solid var(--violet-color-border-subtle);
		border-radius: var(--violet-radius-control);
		background: var(--violet-color-surface-card);
		color: var(--violet-color-text-primary);
	}
	.task-card:focus-visible {
		outline: var(--violet-shell-size-focus) solid var(--violet-color-focus-ring);
		outline-offset: var(--violet-space-inline-hairline);
	}
	.row-head {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: var(--violet-space-inline-tight);
	}
	.row-title {
		margin: 0;
		min-inline-size: 0;
		font-size: var(--violet-type-label-size);
		line-height: var(--violet-type-label-line);
		font-weight: var(--violet-weight-semibold);
		color: var(--violet-color-text-primary);
		overflow-wrap: anywhere;
	}
	.badge {
		flex-shrink: 0;
		display: inline-flex;
		align-items: center;
		padding-block: var(--violet-space-inline-hairline);
		padding-inline: var(--violet-space-inline-tight);
		border: 1px solid var(--violet-color-border-subtle);
		border-radius: var(--violet-radius-round);
		font-size: var(--violet-type-caption-size);
		line-height: var(--violet-type-caption-line);
		font-weight: var(--violet-weight-semibold);
		background: var(--violet-color-surface-subtle);
		color: var(--violet-color-text-secondary);
	}
	.badge[data-tone='accent'] {
		background: var(--violet-color-accent-background);
		color: var(--violet-color-accent-text);
		border-color: var(--violet-color-control-selected-border);
	}
	.badge[data-tone='success'] {
		background: var(--violet-color-state-success-background);
		color: var(--violet-color-state-success-text);
		border-color: var(--violet-color-state-success-border);
	}
	.badge[data-tone='danger'] {
		background: var(--violet-color-state-danger-background);
		color: var(--violet-color-state-danger-text);
		border-color: var(--violet-color-state-danger-border);
	}
	.badge[data-tone='warning'] {
		background: var(--violet-color-state-warning-background);
		color: var(--violet-color-state-warning-text);
		border-color: var(--violet-color-state-warning-border);
	}
	.meta {
		margin: 0;
		color: var(--violet-color-text-secondary);
		font-size: var(--violet-type-caption-size);
		line-height: var(--violet-type-caption-line);
		font-weight: var(--violet-type-caption-weight);
	}
	.status-message {
		margin: 0;
		color: var(--violet-color-text-primary);
		font-size: var(--violet-type-body-size);
		line-height: var(--violet-type-body-line);
		font-weight: var(--violet-type-body-weight);
		overflow-wrap: anywhere;
		white-space: pre-wrap;
	}
	.unreadable-note {
		margin: 0;
		color: var(--violet-color-state-warning-text);
		font-size: var(--violet-type-body-size);
		line-height: var(--violet-type-body-line);
		font-weight: var(--violet-type-body-weight);
	}
	.output {
		margin: 0;
		padding: var(--violet-space-inline-tight);
		border: 1px solid var(--violet-color-border-subtle);
		border-radius: var(--violet-radius-inset);
		background: var(--violet-color-surface-subtle);
		color: var(--violet-color-text-primary);
		font-family: var(--violet-font-family-mono);
		font-size: var(--violet-type-caption-size);
		line-height: var(--violet-type-caption-line);
		font-weight: var(--violet-type-caption-weight);
		white-space: pre-wrap;
		overflow-wrap: anywhere;
	}
	.actions {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: var(--violet-space-inline-tight);
	}
	.action:disabled,
	.action[aria-disabled='true'] {
		opacity: 0.55;
		cursor: not-allowed;
	}
	@media (prefers-reduced-motion: reduce) {
		dialog,
		dialog[open] {
			transition-duration: var(--violet-duration-fast);
		}
	}
	@media (forced-colors: active) {
		dialog {
			border: 1px solid CanvasText;
			background: Canvas;
			color: CanvasText;
			box-shadow: none;
		}
		.header {
			border-block-end-color: CanvasText;
		}
		.title,
		.live,
		.empty,
		.hint,
		.error,
		.meta,
		.status-message,
		.unreadable-note {
			color: CanvasText;
		}
		.task-card,
		.badge,
		.badge[data-tone='accent'],
		.badge[data-tone='success'],
		.badge[data-tone='danger'],
		.badge[data-tone='warning'],
		.output {
			border-color: CanvasText;
			background: Canvas;
			color: CanvasText;
		}
		.title:focus-visible,
		.task-card:focus-visible {
			outline-color: Highlight;
		}
		.action:disabled,
		.action[aria-disabled='true'] {
			border-color: GrayText;
			background: ButtonFace;
			color: GrayText;
		}
	}
`,
];

interface RowDom {
	item: HTMLLIElement;
	title: HTMLHeadingElement;
	badge: HTMLSpanElement;
	meta: HTMLParagraphElement;
	statusMessage: HTMLParagraphElement;
	note: HTMLParagraphElement;
	output: HTMLPreElement;
	actions: HTMLDivElement;
	cancelBtn: HTMLButtonElement;
	stateBtn: HTMLButtonElement;
	readResultBtn: HTMLButtonElement;
	stateOutput: HTMLPreElement;
	currentTaskId: string;
	currentTaskStateCmd: string;
}

export class LoamTasksPanel extends FASTElement {
	declare dialog: HTMLDialogElement;
	declare closeButton: HTMLButtonElement;
	declare list: HTMLUListElement;
	declare loading: boolean;
	declare hasTasks: boolean;
	declare error: string | null;
	declare announcement: string;

	controller: TasksController | null = null;
	onClosed: ((restoreFocus: boolean) => void) | null = null;

	#unsubscribe: (() => void) | null = null;
	#tickTimer: ReturnType<typeof setInterval> | undefined;
	#restoreFocusOnClose = true;
	#rows = new Map<string, RowDom>();
	#cancelling = new Set<string>();
	#checkingState = new Set<string>();
	#stateOutputs = new Map<string, string>();
	#readingResult = new Set<string>();
	#autoReadIds = new Set<string>();

	constructor() {
		super();
		this.loading = false;
		this.hasTasks = false;
		this.error = null;
		this.announcement = '';
	}

	get isOpen(): boolean {
		return this.dialog?.open === true;
	}

	override disconnectedCallback(): void {
		this.#stopSub();
		this.#stopTick();
		super.disconnectedCallback();
	}

	/** Open the panel as a modal dialog and subscribe to live task updates. */
	async open(controller: TasksController, onOpened?: () => void): Promise<void> {
		this.controller = controller;
		this.#restoreFocusOnClose = true;
		for (let attempt = 0; attempt < 60 && typeof this.dialog?.showModal !== 'function'; attempt++) {
			await Updates.next();
		}
		if (typeof this.dialog?.showModal !== 'function') return;
		this.#stopSub();
		this.#unsubscribe = controller.subscribe(() => this.#render());
		this.#render();
		if (!this.dialog.open) {
			this.dialog.showModal();
			onOpened?.();
			this.shadowRoot?.querySelector<HTMLElement>('#task-panel-heading')?.focus();
		} else {
			onOpened?.();
		}
		this.#startTick();
		await controller.refresh();
		this.#autoReadFinishedResults();
	}

	/** Close the dialog; `handleClose` notifies the host and cleans up timers. */
	close(restoreFocus = true): void {
		if (!this.dialog?.open) return;
		this.#restoreFocusOnClose = restoreFocus;
		this.dialog.close();
	}

	handleRefresh(): void {
		if (!this.controller || this.loading) return;
		this.#autoReadIds.clear();
		void this.controller.refresh().then(() => this.#autoReadFinishedResults());
	}

	handleCancel(event: Event): void {
		event.preventDefault();
		this.close(true);
	}

	handleClose(): void {
		const restore = this.#restoreFocusOnClose;
		this.#restoreFocusOnClose = true;
		this.#stopSub();
		this.#stopTick();
		this.#autoReadIds.clear();
		this.onClosed?.(restore);
	}

	handleKeydown(event: KeyboardEvent): boolean {
		trapTab(event, this.dialog);
		return true;
	}

	handleBackdropClick(event: MouseEvent): void {
		if (event.target === this.dialog) this.close(true);
	}

	#stopSub(): void {
		this.#unsubscribe?.();
		this.#unsubscribe = null;
	}

	#startTick(): void {
		this.#stopTick();
		this.#tickTimer = setInterval(() => {
			if (!this.isOpen || !this.controller) return;
			const { tasks } = this.controller.snapshot();
			if (tasks.some((t) => isRunningTaskState(t.state))) this.#render();
		}, 1000);
	}

	#stopTick(): void {
		if (this.#tickTimer !== undefined) {
			clearInterval(this.#tickTimer);
			this.#tickTimer = undefined;
		}
	}

	/** Fetch results once on panel open for finished tasks whose result isn't cached yet (§9.1). */
	#autoReadFinishedResults(): void {
		const controller = this.controller;
		if (!controller || !this.isOpen) return;
		const { tasks, results } = controller.snapshot();
		for (const task of tasks) {
			if (
				(task.state === 'completed' || task.state === 'failed') &&
				!results.has(task.id) &&
				!this.#autoReadIds.has(task.id)
			) {
				this.#autoReadIds.add(task.id);
				void controller.readTask(task.id);
			}
		}
	}

	#createRow(taskId: string): RowDom {
		const doc = this.ownerDocument;
		const item = doc.createElement('li');
		item.className = 'task-card';
		item.tabIndex = -1;
		item.dataset.taskId = taskId;

		const head = doc.createElement('div');
		head.className = 'row-head';
		const title = doc.createElement('h3');
		title.className = 'row-title';
		const badge = doc.createElement('span');
		badge.className = 'badge';
		head.append(title, badge);

		const meta = doc.createElement('p');
		meta.className = 'meta';

		const statusMessage = doc.createElement('p');
		statusMessage.className = 'status-message';

		const note = doc.createElement('p');
		note.className = 'hint';

		const output = doc.createElement('pre');
		output.className = 'output';

		const stateOutput = doc.createElement('pre');
		stateOutput.className = 'output state-output';

		const actions = doc.createElement('div');
		actions.className = 'actions';

		const cancelBtn = doc.createElement('button');
		cancelBtn.type = 'button';
		cancelBtn.className = 'action cancel-action';
		cancelBtn.textContent = 'Cancel';

		const readResultBtn = doc.createElement('button');
		readResultBtn.type = 'button';
		readResultBtn.className = 'action result-action';
		readResultBtn.textContent = 'Show result';

		const stateBtn = doc.createElement('button');
		stateBtn.type = 'button';
		stateBtn.className = 'action task-state-action';

		const dom: RowDom = {
			item,
			title,
			badge,
			meta,
			statusMessage,
			note,
			output,
			actions,
			cancelBtn,
			stateBtn,
			readResultBtn,
			stateOutput,
			currentTaskId: taskId,
			currentTaskStateCmd: '',
		};

		cancelBtn.addEventListener('click', () => {
			void this.#onCancelClick(dom.currentTaskId);
		});
		readResultBtn.addEventListener('click', () => {
			void this.#onReadResultClick(dom.currentTaskId);
		});
		stateBtn.addEventListener('click', () => {
			if (dom.currentTaskStateCmd) {
				void this.#onTaskStateClick(dom.currentTaskId, dom.currentTaskStateCmd);
			}
		});

		actions.append(cancelBtn, readResultBtn, stateBtn);
		item.append(head, meta, statusMessage, note, output, stateOutput, actions);
		return dom;
	}

	async #onCancelClick(taskId: string): Promise<void> {
		if (!this.controller || this.#cancelling.has(taskId)) return;
		this.#cancelling.add(taskId);
		this.#render();
		try {
			const res = await this.controller.cancelTask(taskId);
			this.announcement = res.message;
		} finally {
			this.#cancelling.delete(taskId);
			this.#render();
		}
	}

	async #onReadResultClick(taskId: string): Promise<void> {
		if (!this.controller || this.#readingResult.has(taskId)) return;
		this.#readingResult.add(taskId);
		this.#render();
		try {
			await this.controller.readTask(taskId);
		} finally {
			this.#readingResult.delete(taskId);
			this.#render();
		}
	}

	async #onTaskStateClick(taskId: string, command: string): Promise<void> {
		if (!this.controller || this.#checkingState.has(taskId)) return;
		this.#checkingState.add(taskId);
		this.#render();
		try {
			const res = await this.controller.runTaskState(command);
			this.#stateOutputs.set(taskId, res.text);
			this.announcement = res.ok ? `Read ${this.controller.commandTitle(command)}.` : res.text;
		} finally {
			this.#checkingState.delete(taskId);
			this.#render();
		}
	}

	#updateRow(
		dom: RowDom,
		task: TaskRecordV1,
		cached: TaskResultCacheEntry | undefined,
		controller: TasksController,
		now: number
	): void {
		const cmdTitle = controller.commandTitle(task.command);
		const app = controller.appTitle(task.instance);
		const taskState = controller.taskStateOf(task.command);

		dom.item.dataset.state = task.state;
		dom.title.textContent = cmdTitle;
		dom.badge.textContent = stateLabelOf(task);
		dom.badge.dataset.tone = badgeToneOf(task.state);
		dom.meta.textContent = [
			app,
			formatStartedBy(task.startedBy, (inst) => controller.appTitle(inst)),
			elapsedTextOf(task, now),
		].join(' · ');

		// §9.1 & §11: statusMessage MUST always be rendered strictly as plain text, never HTML.
		const msg = task.statusMessage?.slice(0, STATUS_MESSAGE_MAX) ?? '';
		dom.statusMessage.textContent = msg;
		dom.statusMessage.hidden = msg.length === 0;

		// Explanatory note (unreadable, input_required, or result-gone warning).
		let noteText = '';
		let isUnreadableNote = false;
		if (task.state === 'unreadable') {
			isUnreadableNote = true;
			noteText =
				'Loam can no longer read this task, and never saw it finish.' +
				(taskState
					? ''
					: " Read the app's own state to see whether the work runs now or how its latest run ended.");
		} else if (task.state === 'input_required') {
			isUnreadableNote = true;
			noteText = 'Waiting on a question Loam cannot answer. Cancel this task.';
		} else if (cached?.resultGoneMessage) {
			noteText = cached.resultGoneMessage;
		}
		dom.note.className = isUnreadableNote ? 'unreadable-note' : 'hint';
		dom.note.textContent = noteText;
		dom.note.hidden = noteText.length === 0;

		// Finished task result while the instance keeps it (§9.1), strictly plain text.
		const resultText = cached?.result !== undefined ? formatTaskResult(cached.result) : '';
		dom.output.textContent = resultText;
		dom.output.hidden = resultText.length === 0;

		// Output of a clicked `task_state` command, strictly plain text.
		const stateText = this.#stateOutputs.get(task.id) ?? '';
		dom.stateOutput.textContent = stateText;
		dom.stateOutput.hidden = stateText.length === 0;

		// Actions: Cancel (while running), Show result (finished without cached result), task_state link (unreadable or result gone).
		const running = isRunningTaskState(task.state);
		const activeEl = this.shadowRoot?.activeElement;
		let focusDropped = false;
		const cancelWasFocused = activeEl === dom.cancelBtn;
		dom.cancelBtn.hidden = !running;
		if (running) {
			const busy = this.#cancelling.has(task.id);
			dom.cancelBtn.textContent = busy ? 'Cancelling…' : 'Cancel';
			dom.cancelBtn.setAttribute('aria-label', `Cancel ${cmdTitle}`);
			if (busy) dom.cancelBtn.setAttribute('aria-disabled', 'true');
			else dom.cancelBtn.removeAttribute('aria-disabled');
		} else if (cancelWasFocused) {
			focusDropped = true;
		}

		const canReadResult =
			(task.state === 'completed' || task.state === 'failed') && cached === undefined;
		const readWasFocused = activeEl === dom.readResultBtn;
		dom.readResultBtn.hidden = !canReadResult;
		if (canReadResult) {
			const busy = this.#readingResult.has(task.id);
			dom.readResultBtn.textContent = busy ? 'Reading…' : 'Show result';
			dom.readResultBtn.setAttribute('aria-label', `Show result for ${cmdTitle}`);
			if (busy) dom.readResultBtn.setAttribute('aria-disabled', 'true');
			else dom.readResultBtn.removeAttribute('aria-disabled');
		} else if (readWasFocused) {
			focusDropped = true;
		}

		const showTaskState =
			Boolean(taskState) && (task.state === 'unreadable' || Boolean(cached?.resultGoneMessage));
		const stateWasFocused = activeEl === dom.stateBtn;
		dom.currentTaskStateCmd = taskState ?? '';
		dom.stateBtn.hidden = !showTaskState;
		if (showTaskState && taskState) {
			const busy = this.#checkingState.has(task.id);
			const stateTitle = controller.commandTitle(taskState);
			dom.stateBtn.dataset.taskState = taskState;
			dom.stateBtn.textContent = busy ? `Checking ${stateTitle}…` : `Check ${stateTitle}`;
			dom.stateBtn.setAttribute('aria-label', `Check ${stateTitle} for ${cmdTitle}`);
			if (busy) dom.stateBtn.setAttribute('aria-disabled', 'true');
			else dom.stateBtn.removeAttribute('aria-disabled');
		} else if (stateWasFocused) {
			focusDropped = true;
		}

		if (focusDropped) {
			dom.item.focus();
		}

		dom.actions.hidden = dom.cancelBtn.hidden && dom.readResultBtn.hidden && dom.stateBtn.hidden;
	}

	#render(): void {
		const controller = this.controller;
		if (!controller) return;
		const { tasks, results, loading, error } = controller.snapshot();
		this.loading = loading;
		this.error = error;
		this.hasTasks = tasks.length > 0;
		if (!this.list) return;

		const now = Date.now();
		const liveIds = new Set(tasks.map((t) => t.id));
		const active = this.shadowRoot?.activeElement;
		let removedFocused = false;

		// Remove gone rows first so DOM order updates don't disturb focus unnecessarily.
		for (const [id, row] of [...this.#rows.entries()]) {
			if (!liveIds.has(id)) {
				if (active && row.item.contains(active)) removedFocused = true;
				row.item.remove();
				this.#rows.delete(id);
				this.#stateOutputs.delete(id);
			}
		}

		// Reconcile rows in newest-first order, updating existing DOM nodes in place.
		for (let i = 0; i < tasks.length; i++) {
			const task = tasks[i] as TaskRecordV1;
			let row = this.#rows.get(task.id);
			if (!row) {
				row = this.#createRow(task.id);
				this.#rows.set(task.id, row);
			}
			this.#updateRow(row, task, results.get(task.id), controller, now);
			const currentAt = this.list.children[i];
			if (currentAt !== row.item) {
				const activeBeforeMove = this.shadowRoot?.activeElement;
				const focusedInRow =
					activeBeforeMove instanceof HTMLElement && row.item.contains(activeBeforeMove)
						? activeBeforeMove
						: null;
				const moveBefore = (
					this.list as HTMLElement & { moveBefore?: (node: Node, child: Node | null) => void }
				).moveBefore;
				if (typeof moveBefore === 'function' && row.item.parentNode === this.list) {
					moveBefore.call(this.list, row.item, currentAt ?? null);
				} else {
					this.list.insertBefore(row.item, currentAt ?? null);
					if (focusedInRow && this.shadowRoot?.activeElement !== focusedInRow) {
						focusedInRow.focus();
					}
				}
			}
		}

		if (removedFocused) {
			const first = this.list.querySelector<HTMLElement>('.task-card');
			(first ?? this.shadowRoot?.querySelector<HTMLElement>('#task-panel-heading'))?.focus();
		}
	}
}

for (const key of ['loading', 'hasTasks', 'error', 'announcement'] as const) {
	observable(LoamTasksPanel.prototype, key);
}

export const tasksPanelDefinition = { name: ELEMENT, template, styles } as const;

let defined: Promise<void> | null = null;

/** Define `<loam-task-panel>` once. */
export function defineTasksPanel(): Promise<void> {
	defined ??= customElements.get(ELEMENT)
		? Promise.resolve()
		: Promise.resolve(LoamTasksPanel.define(tasksPanelDefinition)).then(() => undefined);
	return defined;
}

/**
 * Toggle or open the shell's background tasks panel lazily (Mail step F8e, §9.1).
 * Mounts `<loam-task-panel>` in `shell.shadowRoot` on first open and keeps `shell.tasksOpen` in sync.
 */
export async function toggleTasksPanel(shell: LoamShell, forceOpen?: boolean): Promise<void> {
	const kernel = shell.kernel;
	const root = shell.shadowRoot;
	if (!kernel || !root) return;
	await defineTasksPanel();
	let panel = root.querySelector<LoamTasksPanel>(ELEMENT);
	if (!panel) {
		panel = shell.ownerDocument.createElement(ELEMENT) as LoamTasksPanel;
		root.append(panel);
	}
	if (panel.isOpen && forceOpen !== true) {
		panel.close(true);
		return;
	}
	if (typeof shell.ensureTasksWatcher === 'function') {
		await shell.ensureTasksWatcher(kernel);
	}
	let controller = getTasksController(shell);
	if (!controller && typeof shell.ensureTasksWatcher !== 'function') {
		watchTasks(shell, kernel);
		controller = getTasksController(shell);
	}
	if (!controller) return;
	panel.onClosed = (restoreFocus) => {
		shell.tasksOpen = false;
		shell.apps?.syncOverlays?.();
		if (!restoreFocus) return;
		const active = deepActiveElement(shell.ownerDocument);
		const insidePanelOrBody =
			active === null ||
			active === shell.ownerDocument.body ||
			active === shell.ownerDocument.documentElement ||
			panel.contains(active) ||
			panel.shadowRoot?.contains(active) === true;
		if (!insidePanelOrBody) return;
		const titlebar = root.querySelector<LoamTitlebar>('loam-titlebar');
		if (shell.runningTasks > 0 && titlebar?.focusTasks()) return;
		titlebar?.shadowRoot?.querySelector<HTMLElement>('button.inbox')?.focus();
	};
	await panel.open(controller, () => {
		if (!panel.isOpen) return;
		shell.tasksOpen = true;
		shell.apps?.syncOverlays?.();
	});
	if (panel.isOpen && !shell.tasksOpen) {
		shell.tasksOpen = true;
		shell.apps?.syncOverlays?.();
	}
}
