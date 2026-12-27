/**
 * @fileoverview `loam-status-action`: a status item with a command (phase 1 specification, 9.3), a
 * button that shows the same muted label and value `loam-status-item` does. A press is an event, and
 * the shell runs the command. A chunk of its own, loaded as the first app with such an item opens
 * (`apps/status-items.ts`).
 */

import { attr, css, FASTElement, html } from '@lushly-dev/fast-element';
import { STATUS_ACTION_EVENT } from '../apps/status-items.js';

const template = html<LoamStatusAction>`
	<button
		class="action"
		type="button"
		aria-disabled="${(x) => (x.disabled ? 'true' : null)}"
		@click="${(x) => x.press()}"
	>
		<span class="label">${(x) => x.label}</span>
		<span class="value"><slot></slot></span>
	</button>
`;

const styles = css`
	:host {
		display: inline-flex;
	}
	:host([hidden]) {
		display: none;
	}
	.action {
		box-sizing: border-box;
		display: inline-flex;
		align-items: center;
		gap: var(--violet-space-inline-tight);
		min-block-size: var(--violet-size-target-compact);
		padding-block: 0;
		padding-inline: var(--violet-space-inline-tight);
		border: 1px solid transparent;
		border-radius: var(--violet-radius-inset);
		background: transparent;
		color: var(--violet-color-text-secondary);
		font: inherit;
		font-size: var(--violet-type-caption-size);
		line-height: var(--violet-type-caption-line);
		font-weight: var(--violet-type-caption-weight);
		white-space: nowrap;
		cursor: pointer;
		transition: background-color var(--violet-duration-fast) var(--violet-easing-standard);
	}
	.label {
		color: var(--violet-color-text-muted);
	}
	.action:not([aria-disabled='true']):hover {
		background: var(--violet-color-action-secondary-hover);
		color: var(--violet-color-text-primary);
	}
	.action:not([aria-disabled='true']):hover .label,
	.action:not([aria-disabled='true']):active .label {
		color: var(--violet-color-text-secondary);
	}
	.action:not([aria-disabled='true']):active {
		background: var(--violet-color-action-secondary-pressed);
		color: var(--violet-color-text-primary);
	}
	.action:focus-visible {
		outline: var(--violet-shell-size-focus) solid var(--violet-color-focus-ring);
		outline-offset: calc(-1 * var(--violet-shell-size-focus));
	}
	.action[aria-disabled='true'] {
		opacity: 0.55;
		cursor: not-allowed;
		background: transparent;
	}
	@media (forced-colors: active) {
		.action,
		.label {
			color: ButtonText;
		}
		.action {
			border-color: ButtonText;
			background: ButtonFace;
		}
		.action:not([aria-disabled='true']):hover,
		.action:not([aria-disabled='true']):active {
			border-color: Highlight;
			background: Highlight;
			color: HighlightText;
		}
		.action:not([aria-disabled='true']):hover .label,
		.action:not([aria-disabled='true']):active .label {
			color: HighlightText;
		}
		.action:focus-visible {
			outline-color: Highlight;
		}
		.action:hover:focus-visible {
			outline-color: HighlightText;
		}
		.action[aria-disabled='true'],
		.action[aria-disabled='true'] .label {
			border-color: GrayText;
			color: GrayText;
		}
	}
`;

export class LoamStatusAction extends FASTElement {
	declare label: string;
	declare command: string;
	declare disabled: boolean;

	constructor() {
		super();
		this.label = '';
		this.command = '';
		this.disabled = false;
	}

	press(): void {
		if (this.disabled) return;
		this.dispatchEvent(
			new CustomEvent(STATUS_ACTION_EVENT, {
				detail: { command: this.command },
				bubbles: true,
				composed: true,
			})
		);
	}
}
attr(LoamStatusAction.prototype, 'label');
attr(LoamStatusAction.prototype, 'command');
attr({ mode: 'boolean' })(LoamStatusAction.prototype, 'disabled');

export const statusActionDefinition = {
	name: 'loam-status-action',
	template,
	styles,
} as const;

let defined: Promise<unknown> | null = null;

/** Define it once; a definition that failed is tried again when next asked for. */
export async function defineStatusAction(): Promise<void> {
	if (customElements.get(statusActionDefinition.name)) return;
	defined ??= LoamStatusAction.define(statusActionDefinition).catch((cause) => {
		defined = null;
		throw cause;
	});
	await defined;
}
