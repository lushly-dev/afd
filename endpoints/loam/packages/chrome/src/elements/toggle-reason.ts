/**
 * @fileoverview Keyboard and touch hints for unavailable toggles, loaded with the first reason.
 */

import { css } from '@lushly-dev/fast-element';
import type { LoamTitlebar } from './titlebar.js';

const reasons = css`
	.reason {
		position: fixed;
		inset-block-start: var(--violet-shell-size-titlebar);
		inset-inline-end: calc(var(--violet-size-target-comfortable) + var(--violet-space-inline-group));
		z-index: calc(var(--violet-z-index-popover) + 1);
		background: var(--violet-color-surface-floating);
		color: var(--violet-color-text-primary);
		border-radius: var(--violet-radius-control);
		box-shadow: var(--violet-shadow-floating);
		padding: var(--violet-space-stack-tight) var(--violet-space-inline-group);
		font-size: var(--violet-type-label-size);
		line-height: var(--violet-type-label-line);
		font-weight: var(--violet-type-label-weight);
	}
	.toggle[aria-describedby]:focus:not([data-dismissed]) + .reason {
		display: block;
	}
	@media (forced-colors: active) {
		.reason {
			border: 1px solid CanvasText;
			background: Canvas;
			color: CanvasText;
		}
	}
`;

function dismiss(this: HTMLButtonElement, event: KeyboardEvent): void {
	if (event.key !== 'Escape' || this.ariaDisabled !== 'true' || this.hasAttribute('data-dismissed'))
		return;
	this.setAttribute('data-dismissed', '');
	event.preventDefault();
	event.stopPropagation();
}

function reset(this: HTMLButtonElement): void {
	this.removeAttribute('data-dismissed');
}

/**
 * The sheet and its listeners live with the title bar. A change of app or section reuses them.
 * The first Escape closes the explanation. Further Escapes reach the open panel as usual.
 */
export function explain(bar: LoamTitlebar): void {
	if (!bar.shadowRoot || reasons.isAttachedTo(bar)) return;
	bar.$fastController.addStyles(reasons);
	for (const button of bar.shadowRoot.querySelectorAll<HTMLButtonElement>('[data-toggle]')) {
		button.addEventListener('keydown', dismiss);
		button.addEventListener('blur', reset);
	}
}
