/**
 * @fileoverview What the dialogs a document's menu opens share, wherever that menu is: how they look, and where focus goes
 * once one closes, since the document's row or tab may go with what was asked (documents specification, 8.1).
 */

import { css } from '@lushly-dev/fast-element';
import { focusFallback } from '../apps/focus-fallback.js';
import { deepActiveElement } from '../elements/events.js';
import type { LoamShell } from '../elements/shell.js';
import type { LoamTree } from './tree.js';

export const dialogStyles = css`
	:host {
		display: contents;
	}
	dialog {
		box-sizing: border-box;
		inline-size: min(92vw, calc(var(--violet-shell-size-main-min) * 1.4));
		max-block-size: 80dvh;
		padding: var(--violet-space-layout-panel);
		border: 1px solid transparent;
		border-radius: var(--violet-radius-floating);
		background: var(--violet-color-surface-floating);
		box-shadow: var(--violet-shadow-floating);
		color: var(--violet-color-text-primary);
	}
	dialog[open],
	form {
		display: grid;
		grid-template-columns: minmax(0, 1fr);
		gap: var(--violet-space-stack-group);
	}
	[hidden],
	p:empty {
		display: none !important;
	}
	h2,
	p {
		margin: 0;
		overflow-wrap: anywhere;
	}
	h2 {
		font-family: var(--violet-font-family-heading);
		font-size: var(--violet-type-heading-section-size);
		line-height: var(--violet-type-heading-section-line);
		font-weight: var(--violet-type-heading-section-weight);
	}
	p {
		font-size: var(--violet-type-body-size);
		line-height: var(--violet-type-body-line);
	}
	label {
		display: grid;
		gap: var(--violet-space-stack-tight);
		color: var(--violet-color-text-secondary);
		font-size: var(--violet-type-label-size);
		line-height: var(--violet-type-label-line);
	}
	.failure {
		color: var(--violet-color-state-danger-text);
	}
	input {
		box-sizing: border-box;
		min-block-size: var(--violet-size-target-natural);
		padding-inline: var(--violet-space-inline-tight);
		border: 1px solid var(--violet-color-field-border);
		border-radius: var(--violet-radius-control);
		background: var(--violet-color-field-background);
		color: var(--violet-color-field-text);
		font: inherit;
		font-size: var(--violet-type-body-size);
		line-height: var(--violet-type-body-line);
	}
	input:hover {
		border-color: var(--violet-color-field-border-hover);
	}
	input:focus-visible {
		border-color: var(--violet-color-field-border-focus);
		outline: var(--violet-shell-size-focus) solid var(--violet-color-focus-ring);
		outline-offset: var(--violet-space-inline-hairline);
	}
	dialog::backdrop {
		background: color-mix(in srgb, var(--violet-color-surface-page) 60%, transparent);
	}
	.actions {
		display: flex;
		justify-content: end;
		gap: var(--violet-space-inline-tight);
	}
	@media (forced-colors: active) {
		dialog {
			border-color: CanvasText;
			background: Canvas;
			color: CanvasText;
		}
		label,
		.failure {
			color: CanvasText;
		}
		input {
			border-color: ButtonText;
			background: Field;
			color: FieldText;
		}
		input:focus-visible {
			outline-color: Highlight;
		}
	}
`;

/** Where focus may go, best first, each asked as it is needed. */
export type Places = Array<() => Element | null | undefined>;

/**
 * Where focus may go once the dialog closes, best first: what has it now; for a tree's row, those the tree itself would
 * give it (`near`); and the tab that shows in the group it is in, or in any other.
 */
export function placesFrom(shell: LoamShell): Places {
	const active = deepActiveElement(shell.ownerDocument);
	// The page's body has it after a press on what takes none.
	const now = active?.matches('body, html') ? null : active;
	const tree = now?.matches('violet-tree-item')
		? ((now.getRootNode() as ShadowRoot).host as LoamTree)
		: undefined;
	const rows = tree?.near((now as HTMLElement).dataset.id as string) ?? [];
	const groups = [...(shell.shadowRoot?.querySelectorAll('loam-editor-group') ?? [])];
	groups.sort((a, b) => Number(b.matches(':focus-within')) - Number(a.matches(':focus-within')));
	return [
		() => now,
		...rows.map((id) => () => tree?.row(id)),
		...groups.map(
			(group) => () => group.shadowRoot?.querySelector('[role="tab"][aria-selected="true"]')
		),
	];
}

/** Give focus to the first of `places` that is still there, else where the shell gives it. */
export function focusBack(shell: LoamShell, places: Places): void {
	for (const place of places) {
		const to = place() as HTMLElement | null | undefined;
		if (to?.isConnected && to.checkVisibility()) {
			to.focus();
			return;
		}
	}
	focusFallback(shell);
}
