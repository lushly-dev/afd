/**
 * @fileoverview A side part as the compact class's modal drawer: a `<dialog>` opened with `showModal()` that holds the
 * part's frame, traps Tab and gives focus back (5.3). A chunk of its own, since a wide window never opens one.
 */

import { css } from '@lushly-dev/fast-element';
import { deepActiveElement } from './events.js';
import { trapTab } from './focus.js';
import type { LoamSidePart } from './side-part.js';

const styles = css`
	.drawer {
		box-sizing: border-box;
		position: fixed;
		inset-block: 0;
		inset-inline: 0 auto;
		margin: 0;
		inline-size: min(85vw, var(--violet-shell-size-drawer-max));
		max-inline-size: none;
		block-size: 100dvh;
		max-block-size: none;
		padding: 0;
		border: 0;
		background: var(--violet-color-surface-floating);
		box-shadow: var(--violet-shadow-floating);
		color: var(--violet-color-text-primary);
		font: inherit;
		opacity: 0;
		transition:
			opacity var(--violet-duration-fast) var(--violet-easing-standard),
			display var(--violet-duration-fast) var(--violet-easing-standard) allow-discrete,
			overlay var(--violet-duration-fast) var(--violet-easing-standard) allow-discrete;
	}
	.drawer.end {
		inset-inline: auto 0;
	}
	.drawer[open] {
		opacity: 1;
		transition:
			opacity var(--violet-duration-base) var(--violet-easing-emphasized),
			display var(--violet-duration-base) var(--violet-easing-emphasized) allow-discrete,
			overlay var(--violet-duration-base) var(--violet-easing-emphasized) allow-discrete;
	}
	@starting-style {
		.drawer[open] {
			opacity: 0;
		}
	}
	.drawer::backdrop {
		background: color-mix(in srgb, var(--violet-color-surface-page) 60%, transparent);
	}
	@media (prefers-reduced-motion: reduce) {
		.drawer,
		.drawer[open] {
			transition-duration: var(--violet-duration-fast);
		}
	}
	@media (forced-colors: active) {
		.drawer {
			border: 1px solid CanvasText;
			background: Canvas;
			color: CanvasText;
		}
	}
`;

export class SideDrawer {
	readonly dialog: HTMLDialogElement;
	readonly #part: LoamSidePart;
	#opener: Element | null = null;

	constructor(part: LoamSidePart) {
		this.#part = part;
		part.$fastController.addStyles(styles);
		this.dialog = part.ownerDocument.createElement('dialog');
		this.dialog.className = part.shellPart === 'sidebar' ? 'drawer' : 'drawer end';
		this.dialog.addEventListener('cancel', (event) => {
			event.preventDefault();
			part.requestClose();
		});
		// The browser closed the drawer itself (Chromium does after a second Escape whose `cancel` it would not let the
		// page keep); ask the shell, so the layout state follows.
		this.dialog.addEventListener('close', () => {
			if (part.mode === 'drawer') part.requestClose();
		});
		this.dialog.addEventListener('keydown', (event) => trapTab(event, this.dialog));
		this.dialog.addEventListener('click', (event) => this.#clicked(event));
		part.shadowRoot?.append(this.dialog);
	}

	open(): void {
		if (this.dialog.open) return;
		this.#opener = deepActiveElement(this.dialog.ownerDocument);
		this.dialog.setAttribute('aria-label', this.#part.heading);
		this.dialog.append(this.#part.frame);
		this.dialog.showModal();
		this.#part.entered = deepActiveElement(this.dialog.ownerDocument);
	}

	close(): void {
		// First, and also for a dialog that closed without this: the part shows its content inline again.
		if (this.dialog.contains(this.#part.frame)) this.#part.shadowRoot?.prepend(this.#part.frame);
		if (!this.dialog.open) return;
		this.dialog.close();
		const opener = this.#opener;
		this.#opener = null;
		if (opener instanceof HTMLElement && opener.isConnected) opener.focus();
	}

	/** A click on the backdrop lands on the dialog itself, outside its box. */
	#clicked(event: MouseEvent): void {
		if (event.target !== this.dialog) return;
		const box = this.dialog.getBoundingClientRect();
		const inside =
			event.clientX >= box.left &&
			event.clientX <= box.right &&
			event.clientY >= box.top &&
			event.clientY <= box.bottom;
		if (!inside) this.#part.requestClose();
	}
}
