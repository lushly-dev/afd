/**
 * @fileoverview `loam-modal`: an overlay's question (phase 1 specification, section 8; phase 4 specification, 6.3 to
 * 6.7), a native `<dialog>` holding an owner line, a title, a body, an app's own element or a prompt's fields, and its
 * answers, as text. In the slot (a modal or a prompt) it opens with `showModal()`, `aria-modal`, and Tab wraps; as a
 * dialog it opens with `show()`, non-modal. Focus starts on the default answer, on cancel when it is `danger`, or on a
 * prompt's first field, and returns to the invoker; a dialog takes no focus when it opens. Escape cancels. It closes
 * when the kernel's state says so. Only a person's press on a button it drew, or their Escape, answers it, through the
 * private callback its renderer bound (`bindAnswer`), with its own id: no event carries an answer, so nothing else on the page, an
 * app's element inside it included, answers as the person (step 4's review). What the kernel accepted is told to
 * `hearAnswers`' listeners, and what it refused shows in place.
 *
 * It can open at any moment, under a pointer that is about to press something else. So its buttons take no pointer until it
 * has been in sight for {@link HOLD_MS}, and a press meanwhile starts that time again (#6471). Keys and assistive technology
 * wait for nothing.
 */

import { css, FASTElement, html, observable, ref, Updates } from '@lushly-dev/fast-element';
import type {
	DialogInputV1,
	ModalInputV1,
	OverlayActionV1,
	PromptInputV1,
} from '@lushly-dev/loam-sdk';
import { actionButton } from '../apps/action-styles.js';
import { deepActiveElement } from './events.js';
import { trapTab } from './focus.js';
import type { InputReader } from './input-reader.js';
import type { PromptFields } from './prompt-fields.js';

/** How long a question is in sight before a pointer can answer it, as Chromium's own prompts have it. */
const HOLD_MS = 500;

/** What the shell shows: a modal's, a dialog's or a prompt's input. */
export type QuestionInput = ModalInputV1 | DialogInputV1 | PromptInputV1;

/** How it shows: in the slot, or as a non-modal dialog. */
export interface QuestionOptions {
	kind: 'modal' | 'dialog' | 'prompt';
	/** The owner line (6.6), empty for the shell's own. */
	from?: string;
	/** An app's own element, mounted for it (6.4). */
	element?: HTMLElement | null;
	/** A prompt's fields, built by the `overlays` chunk. */
	fields?: PromptFields | null;
	/**
	 * Which of the kernel's own prompts it is (phase 4 specification, 7.1 to 7.3). A confirmation takes no field and
	 * focuses Decline, never Confirm, so a person typing elsewhere cannot confirm with Enter (step 4's record).
	 */
	asks?: 'input' | 'confirmation' | 'close';
	/**
	 * What the person reads before they answer (7.2, R15): a confirmation's input as it will run, or the input a copilot
	 * suggested, which stands in `fields`. While some of it can't be reached, no answer but cancel is taken (#6491).
	 */
	details?: InputReader;
}

const template = html<LoamModal>`
	<dialog
		${ref('dialog')}
		aria-labelledby="modal-title"
		aria-describedby="modal-body"
		@cancel="${(x, c) => x.handleCancel(c.event)}"
		@close="${(x) => x.handleClosed()}"
		@keydown="${(x, c) => x.handleKeydown(c.event as KeyboardEvent)}"
		@pointerdown="${(x) => x.handlePointer()}"
		@mousedown="${(x, c) => x.handleMouse(c.event)}"
	>
		<p class="from" ?hidden="${(x) => !x.from}">${(x) => x.from}</p>
		<h2 id="modal-title">${(x) => x.input?.title ?? ''}</h2>
		<p id="modal-body" ?hidden="${(x) => !x.input?.body}">${(x) => x.input?.body ?? ''}</p>
		<div class="content" ${ref('content')}></div>
		<p class="error" role="alert" ?hidden="${(x) => !x.error}">${(x) => x.error}</p>
		<div class="buttons" ${ref('buttons')}></div>
	</dialog>
`;

const styles = [
	actionButton,
	css`
		:host {
			display: contents;
		}
		[hidden] {
			display: none;
		}
		dialog {
			box-sizing: border-box;
			/* For a confirmation, which is a flex box: here, so it stays a column while it fades out. */
			flex-direction: column;
			inline-size: min(92vw, var(--violet-shell-size-main-min));
			max-block-size: 80dvh;
			padding: var(--violet-space-layout-page);
			border: 0;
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
		/* A dialog sits at the inline end, above the parts; the next ones above it (data-stack, its place). */
		dialog:not(:modal) {
			position: fixed;
			inset: auto var(--violet-space-layout-page) var(--violet-space-layout-page) auto;
			z-index: var(--violet-z-index-popover);
			margin: 0;
			inline-size: min(92vw, var(--violet-shell-size-sidebar-max));
			border: 1px solid var(--violet-color-border-strong);
		}
		:host([data-stack='1']) dialog:not(:modal) {
			inset-block-end: calc(var(--violet-space-layout-page) + var(--violet-shell-size-titlebar) * 2);
		}
		:host([data-stack='2']) dialog:not(:modal) {
			inset-block-end: calc(var(--violet-space-layout-page) + var(--violet-shell-size-titlebar) * 4);
		}
		:host([data-stack='3']) dialog:not(:modal) {
			inset-block-end: calc(var(--violet-space-layout-page) + var(--violet-shell-size-titlebar) * 6);
		}
		dialog[open] {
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
		h2 {
			margin-block: 0 var(--violet-space-stack-group);
			font-size: var(--violet-type-heading-section-size);
			line-height: var(--violet-type-heading-section-line);
			font-weight: var(--violet-type-heading-section-weight);
			overflow-wrap: anywhere;
		}
		p {
			margin-block: 0 var(--violet-space-stack-section);
			color: var(--violet-color-text-secondary);
			font-size: var(--violet-type-body-size);
			line-height: var(--violet-type-body-line);
			overflow-wrap: anywhere;
		}
		.from {
			margin-block-end: var(--violet-space-stack-tight);
			font-size: var(--violet-type-label-size);
			line-height: var(--violet-type-label-line);
		}
		.error {
			color: var(--violet-color-state-danger-text);
		}
		.content:empty {
			display: none;
		}
		.content {
			margin-block-end: var(--violet-space-stack-section);
		}
		/*
		 * A long input scrolls by itself, between the question and its answers: an app chooses how long it is. In a low
		 * window the dialog takes nearly all of it, so an app's longest name and question leave the answers in sight.
		 */
		dialog[open]:has(.details) {
			display: flex;
			max-block-size: max(
				80dvh,
				min(100dvh - var(--violet-space-stack-section) * 2, var(--violet-shell-size-main-min))
			);
		}
		.content:has(> .details) {
			display: flex;
			min-block-size: calc(var(--violet-type-body-line) + var(--violet-space-inline-tight) * 2);
		}
		/*
		 * The input a copilot suggested stands above the fields it fills. It scrolls by itself too, and the fields with it,
		 * so the question and the answers stay in sight here as well. The room at the sides is for a field's focus ring, and
		 * the scroll padding for WebKit, which brings a field's text into sight and not its edge.
		 */
		.content:has(> .fields .details) {
			overflow: auto;
			scroll-padding-block: var(--violet-type-body-line);
			min-block-size: calc(var(--violet-type-body-line) * 6);
			margin-inline: calc(var(--violet-space-inline-tight) * -1);
			padding-inline: var(--violet-space-inline-tight);
		}
		.content:has(> .reader) {
			display: flex;
			overflow: auto;
			min-block-size: calc(var(--violet-type-body-line) + var(--violet-space-inline-tight) * 2);
		}
		.fields .details {
			max-block-size: 25dvh;
			box-sizing: border-box;
			margin-block-end: var(--violet-space-stack-group);
		}
		.details {
			flex: 1;
			overflow: auto;
			margin: 0;
			padding: var(--violet-space-inline-tight);
			border-radius: var(--violet-radius-control);
			background: var(--violet-color-surface-subtle);
			color: var(--violet-color-text-primary);
			font-family: var(--violet-font-family-mono);
			/* A space at a line's end takes its room: hung past it, Firefox and WebKit cut off text written right to left. */
			white-space: break-spaces;
		}
		.field {
			display: flex;
			flex-direction: column;
			gap: var(--violet-space-stack-tight);
			margin-block-end: var(--violet-space-stack-group);
			font-size: var(--violet-type-label-size);
			line-height: var(--violet-type-label-line);
			font-weight: var(--violet-type-label-weight);
		}
		.field.check {
			flex-direction: row-reverse;
			justify-content: flex-end;
			align-items: center;
		}
		.field .hint {
			margin: 0;
			font-weight: var(--violet-type-body-weight);
		}
		input:not([type='checkbox']),
		select {
			box-sizing: border-box;
			min-block-size: var(--violet-size-target-natural);
			padding-inline: var(--violet-space-inline-tight);
			border: 1px solid var(--violet-color-field-border);
			border-radius: var(--violet-radius-control);
			background: var(--violet-color-field-background);
			color: var(--violet-color-field-text);
			font: inherit;
			font-weight: var(--violet-type-body-weight);
		}
		input[type='checkbox'] {
			inline-size: var(--violet-size-target-compact);
			block-size: var(--violet-size-target-compact);
			margin: 0;
		}
		input:focus-visible,
		select:focus-visible {
			outline: var(--violet-shell-size-focus) solid var(--violet-color-focus-ring);
			outline-offset: var(--violet-space-inline-hairline);
			border-color: var(--violet-color-field-border-focus);
		}
		input[aria-invalid='true'] {
			border-color: var(--violet-color-field-border-invalid);
		}
		.details:focus-visible {
			outline: var(--violet-shell-size-focus) solid var(--violet-color-focus-ring);
			outline-offset: calc(var(--violet-shell-size-focus) * -1);
		}
		.buttons {
			display: flex;
			flex-wrap: wrap;
			justify-content: flex-end;
			gap: var(--violet-space-inline-group);
		}
		.buttons[data-held] {
			pointer-events: none;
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
			}
			p,
			.error {
				color: CanvasText;
			}
			.details {
				border: 1px solid CanvasText;
			}
			.details:focus-visible {
				outline-color: Highlight;
			}
		}
	`,
];

/** The answers a question offers (6.4): its actions with cancel, or cancel and confirm. */
function answersOf(input: QuestionInput): OverlayActionV1[] {
	const given = input as {
		actions?: OverlayActionV1[];
		confirmLabel?: string;
		cancelLabel?: string;
		danger?: boolean;
	};
	const cancel: OverlayActionV1 = { id: 'cancel', label: given.cancelLabel ?? 'Cancel' };
	if (given.actions) {
		return given.actions.some((action) => action.id === 'cancel')
			? given.actions
			: [cancel, ...given.actions];
	}
	return [
		cancel,
		{ id: 'confirm', label: given.confirmLabel ?? 'OK', tone: given.danger ? 'danger' : 'primary' },
	];
}

/**
 * A person's answer to a question, with the id of the question shown when they gave it; `withdrawn` when the dialog
 * closed with no gesture of theirs before it (step 6's second round, 6).
 */
export type AnswerFn = (
	overlayId: string,
	result: string,
	value?: unknown,
	reason?: 'withdrawn'
) => void;

/**
 * Each question's answer callback, held here and never on the element (the trust review's blocker 1): nothing that
 * reaches the element, an app's own element inside it among them, can call or replace it.
 */
const ANSWERS = new WeakMap<object, AnswerFn>();

/** Bind a question's answer to its renderer's callback; only the renderer, which imports this, does. */
export function bindAnswer(question: LoamModal, answer: AnswerFn): void {
	ANSWERS.set(question, answer);
}

export class LoamModal extends FASTElement {
	declare input: QuestionInput | null;
	declare from: string;
	declare error: string;
	declare dialog: HTMLDialogElement;
	declare content: HTMLElement;
	declare buttons: HTMLElement;
	overlayId = '';
	kind: QuestionOptions['kind'] = 'modal';
	#fields: PromptFields | null = null;
	/** A `close` the shell's own `hide()` queued, which reports nothing whenever it arrives (the review's 6). */
	#closing = false;
	#opener: Element | null = null;
	#held: ReturnType<typeof setTimeout> | undefined;

	constructor() {
		super();
		this.input = null;
		this.from = '';
		this.error = '';
	}

	get isOpen(): boolean {
		return this.dialog?.open === true;
	}

	/** Show it, once its text is in, with focus on its first answer or field. */
	async show(
		overlayId: string,
		input: QuestionInput,
		options: QuestionOptions = { kind: 'modal' }
	): Promise<void> {
		this.overlayId = overlayId;
		this.#escaped = false;
		this.kind = options.kind;
		this.input = input;
		this.from = options.from ?? '';
		this.error = '';
		await Updates.next();
		if (this.overlayId !== overlayId) return;
		const doc = this.ownerDocument;
		this.content.replaceChildren();
		this.#fields = null;
		if (options.kind === 'prompt' && options.fields) {
			this.#fields = options.fields;
			this.content.append(this.#fields.element);
		} else if (options.element) this.content.append(options.element);
		else if (options.details) this.content.append(options.details.element);
		this.buttons.replaceChildren();
		const answers = answersOf(input);
		let first: HTMLElement | null = null;
		for (const answer of answers) {
			const button = doc.createElement('button');
			button.type = 'button';
			const tone =
				answer.tone === 'danger'
					? 'danger'
					: answer.tone === 'primary' || answer.default
						? 'primary'
						: '';
			// `cancel` and `confirm` keep phase 1's classes, which the shell's own tests press.
			const which = answer.id === 'cancel' || answer.id === 'confirm' ? answer.id : '';
			button.className = ['action', tone, which].filter(Boolean).join(' ');
			button.textContent = answer.label;
			button.dataset.answer = answer.id;
			// A person's press alone: a script's `click()` is not trusted, and answers nothing.
			button.addEventListener('click', (event) => {
				if (event.isTrusted) this.#answer(answer.id);
			});
			this.buttons.append(button);
			if (answer.default) first = button;
		}
		this.#withhold(options.details);
		const danger = (input as { danger?: boolean }).danger === true;
		if (options.asks === 'confirmation')
			first = this.buttons.querySelector<HTMLElement>('[data-answer="cancel"]');
		first ??= this.buttons.querySelector<HTMLElement>(
			`[data-answer="${danger ? 'cancel' : answers.some((each) => each.id === 'confirm') ? 'confirm' : 'cancel'}"]`
		);
		this.#hold();
		this.#opener = deepActiveElement(doc);
		if (options.kind === 'dialog') {
			this.dialog.removeAttribute('aria-modal');
			this.dialog.show();
			// A dialog opens beside the work: it takes no focus from it (the review's 10), though `show()` moves focus
			// in; it goes back to where the person was. A press, or Tab, reaches the dialog.
			const was = this.#opener;
			if (was instanceof HTMLElement && was.isConnected && was !== doc.body) {
				was.focus({ preventScroll: true });
			}
			return;
		}
		// A modal and a prompt are modal (section 15), whatever an assistive technology makes of `showModal`.
		this.dialog.setAttribute('aria-modal', 'true');
		this.dialog.showModal();
		// An input that scrolls can be reached by the keyboard. A short one is no stop on the way to the answers.
		for (const details of this.content.querySelectorAll<HTMLElement>('.details'))
			if (details.scrollHeight > details.clientHeight) details.tabIndex = 0;
		// A browser may keep how far the last question's fields were scrolled.
		this.content.scrollTop = 0;
		(this.#fields?.first ?? first)?.focus();
		// In a window too low for all of it, a confirmation still starts with what is asked.
		if (options.asks === 'confirmation') this.dialog.scrollTop = 0;
	}

	/** Close it, returning focus to the invoker. False when the invoker has gone, as a switch removes it. */
	hide(): boolean {
		this.overlayId = '';
		if (!this.dialog?.open) return true;
		const inside =
			this.contains(deepActiveElement(this.ownerDocument)) ||
			this.shadowRoot?.activeElement != null;
		this.#closing = true;
		this.dialog.close();
		this.content.replaceChildren();
		const opener = this.#opener;
		this.#opener = null;
		// A non-modal dialog the person was not in leaves focus where it is.
		if (this.kind === 'dialog' && !inside) return true;
		if (opener instanceof HTMLElement && opener.isConnected && !opener.closest('[inert]')) {
			opener.focus();
			return true;
		}
		return false;
	}

	/** What the person has yet to be able to read all of, while they can only cancel. */
	#unread: InputReader | null = null;

	/** Let nothing but cancel answer until all of `details` can be reached, and say why (7.2, #6491). */
	#withhold(details: InputReader | undefined): void {
		this.#unread = details?.waits() ? details : null;
		const notes = this.#unread?.notes ?? '';
		this.dialog.setAttribute('aria-describedby', `modal-body ${notes}`.trim());
		for (const button of this.buttons.children) {
			if ((button as HTMLElement).dataset.answer === 'cancel') continue;
			if (this.#unread) {
				button.setAttribute('aria-disabled', 'true');
				button.setAttribute('aria-describedby', notes);
			} else {
				button.removeAttribute('aria-disabled');
				button.removeAttribute('aria-describedby');
			}
		}
		if (!this.#unread || !details) return;
		details.onready = () => {
			if (this.#unread !== details) return;
			this.#withhold(details);
			// A pointer still on its way to what was there before answers nothing.
			this.#hold();
		};
	}

	/** Let no pointer answer for {@link HOLD_MS}, counted from when it is drawn: in a window that is not in sight, never. */
	#hold(): void {
		const held = this.overlayId;
		clearTimeout(this.#held);
		this.buttons.dataset.held = '';
		requestAnimationFrame(() => {
			if (this.overlayId !== held) return;
			clearTimeout(this.#held);
			this.#held = setTimeout(() => delete this.buttons.dataset.held, HOLD_MS);
		});
	}

	/** A press while it is held was meant for what was there before, and another may follow it. */
	handlePointer(): boolean {
		if (this.buttons.dataset.held !== undefined) this.#hold();
		return true;
	}

	/** Such a press on a button reaches the dialog, and would take the focus from the first answer. A field still gets it. */
	handleMouse(event: Event): boolean {
		return this.buttons.dataset.held === undefined || event.target !== this.dialog;
	}

	/** What the kernel refused of an answer, shown in place, the prompt kept open. */
	refuse(message: string): void {
		this.error = message;
		this.#fields?.first?.setAttribute('aria-invalid', 'true');
	}

	#answer(result: string, reason?: 'withdrawn'): void {
		if (this.overlayId === '' || (this.#unread && result !== 'cancel')) return;
		const value = result !== 'cancel' && this.#fields ? this.#fields.read() : undefined;
		ANSWERS.get(this)?.(this.overlayId, result, value, reason);
	}

	/** A person's own Escape since it opened: the browser's close that follows is theirs (second round, 6). */
	#escaped = false;

	handleCancel(event: Event): void {
		event.preventDefault();
		if (!event.isTrusted) return;
		// Its Escape is handled here, the dialog kept open: a later close with no gesture is not theirs (third round, F;
		// Opus 5). One the browser will not let be kept (Chromium's second Escape) is handled by the close that follows.
		if (event.cancelable) this.#escaped = false;
		this.#answer('cancel');
	}

	/**
	 * The browser closed it itself, as Chromium does on a second Escape: the kernel must hear. The `close` the shell's own
	 * `hide()` queued is its own, whenever it arrives, even after the next question took this `<dialog>`, so it never
	 * cancels that one (the review's 6).
	 */
	handleClosed(): void {
		if (this.#closing) {
			this.#closing = false;
			return;
		}
		// The browser closed it on a person's Escape: their cancel. Closed with no gesture of theirs, as a script's
		// `close()` does: the question ends `withdrawn`, which never counts as the person's decline (second round, 6).
		if (this.overlayId !== '' && !this.dialog.open) {
			const escaped = this.#escaped;
			this.#escaped = false;
			this.#answer('cancel', escaped ? undefined : 'withdrawn');
		}
	}

	handleKeydown(event: KeyboardEvent): boolean {
		if (event.key === 'Escape' && event.isTrusted) this.#escaped = true;
		if (this.kind === 'dialog') {
			// A non-modal dialog has no cancel event of its own: a person's Escape cancels it here.
			if (event.key === 'Escape' && !event.defaultPrevented && event.isTrusted) {
				event.preventDefault();
				this.#escaped = false;
				this.#answer('cancel');
			}
			return true;
		}
		trapTab(event, this.dialog);
		return true;
	}
}
for (const name of ['input', 'from', 'error'] as const) observable(LoamModal.prototype, name);

export const modalDefinition = { name: 'loam-modal', template, styles } as const;
