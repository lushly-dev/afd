/** @fileoverview The console's stylesheet: tokens only, and the adapters' classes (7.7, 9.7, 9.8). */

import { css } from '@lushly-dev/fast-element';

export const consoleStyles = css`
	:host {
		display: block;
		position: relative;
		box-sizing: border-box;
		container-type: inline-size;
		padding: var(--violet-space-layout-page);
		color: var(--violet-color-text-primary);
		--violet-listbox-min-inline-size: 0;
	}
	/* Over .group and the rest, which set display at the same specificity. */
	:host([hidden]),
	[hidden] {
		display: none !important;
	}
	h1,
	h2,
	h3,
	p,
	dl,
	dd,
	ul,
	fieldset,
	legend {
		margin: 0;
		padding: 0;
	}
	h1 {
		font-size: var(--violet-type-heading-page-size);
		line-height: var(--violet-type-heading-page-line);
		font-weight: var(--violet-type-heading-page-weight);
		overflow-wrap: anywhere;
	}
	h2 {
		font-size: var(--violet-type-heading-section-size);
		line-height: var(--violet-type-heading-section-line);
		font-weight: var(--violet-type-heading-section-weight);
		overflow-wrap: anywhere;
	}
	h3 {
		font-size: var(--violet-type-body-size);
		line-height: var(--violet-type-body-line);
		font-weight: var(--violet-weight-semibold);
		overflow-wrap: anywhere;
	}
	/* minmax(0, 1fr), so an unbroken name wraps at 320 CSS pixels and does not widen the rest (WCAG 1.4.10). */
	.stack,
	.capabilities-panel {
		display: grid;
		grid-template-columns: minmax(0, 1fr);
		gap: var(--violet-space-layout-page);
	}
	.group {
		display: grid;
		grid-template-columns: minmax(0, 1fr);
		gap: var(--violet-space-stack-group);
		align-content: start;
		min-inline-size: 0;
	}
	.secondary {
		color: var(--violet-color-text-secondary);
		overflow-wrap: anywhere;
	}
	.name {
		color: var(--violet-color-text-secondary);
		font-size: var(--violet-type-label-size);
		line-height: var(--violet-type-label-line);
		overflow-wrap: anywhere;
	}
	.mono {
		font-family: var(--violet-font-family-mono);
		font-size: var(--violet-type-label-size);
		line-height: var(--violet-type-label-line);
		overflow-wrap: anywhere;
	}
	.notice,
	.command-description,
	.result-status,
	.refresh-status,
	.filter-status,
	.action-status {
		overflow-wrap: anywhere;
	}
	.sr-only,
	.action-status:empty {
		position: absolute;
		inline-size: 1px;
		block-size: 1px;
		padding: 0;
		margin: 0;
		overflow: hidden;
		clip-path: inset(50%);
		white-space: nowrap;
		border: 0;
	}
	/*
	 * A notice is a card one surface step up with the components' card shadow, as violet-card is, and a failure
	 * the danger tint and state border, as violet-alert is (Refined, D159): the state border is transparent in
	 * light and dark and the failure's only edge in high contrast. The transparent border keeps the box for
	 * forced colors, below.
	 */
	.notice {
		padding: var(--violet-space-layout-panel);
		border: 1px solid transparent;
		border-radius: var(--violet-radius-floating);
		background: var(--violet-color-surface-card);
		box-shadow: var(--violet-shadow-card);
	}
	.failure {
		border-color: var(--violet-color-state-danger-border);
		background: var(--violet-color-state-danger-background);
		box-shadow: none;
		color: var(--violet-color-state-danger-text);
	}
	.confirmation-cue {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		justify-content: space-between;
		gap: var(--violet-space-inline-group);
		border-color: var(--violet-color-state-warning-border);
		background: var(--violet-color-state-warning-background);
		box-shadow: none;
		color: var(--violet-color-state-warning-text);
	}
	.confirmation-badge {
		font-weight: var(--violet-weight-semibold);
		overflow-wrap: anywhere;
	}
	.command-flag {
		font-weight: var(--violet-weight-semibold);
	}
	.instance,
	.meta-list {
		display: flex;
		flex-wrap: wrap;
		gap: var(--violet-space-stack-tight) var(--violet-space-layout-page);
	}
	.instance dt,
	.meta-list dt {
		color: var(--violet-color-text-secondary);
		font-size: var(--violet-type-label-size);
		line-height: var(--violet-type-label-line);
	}
	.instance dd,
	.meta-list dd {
		overflow-wrap: anywhere;
	}
	/* Console view tabs: non-color selected edge + weight + aria-selected (loam-design). */
	.tablist {
		display: flex;
		flex-wrap: wrap;
		gap: var(--violet-space-inline-tight);
		border-block-end: 1px solid var(--violet-color-border-subtle);
	}
	.tab {
		appearance: none;
		border: 0;
		border-block-end: var(--violet-space-inline-hairline) solid transparent;
		border-radius: var(--violet-radius-control) var(--violet-radius-control) 0 0;
		padding: var(--violet-space-stack-tight) var(--violet-space-inline-group);
		min-block-size: var(--violet-size-target-natural);
		background: transparent;
		color: var(--violet-color-text-secondary);
		font-family: var(--violet-font-family-body);
		font-size: var(--violet-type-label-size);
		line-height: var(--violet-type-label-line);
		font-weight: var(--violet-type-label-weight);
		cursor: pointer;
	}
	.tab:hover {
		background: var(--violet-color-surface-subtle);
		color: var(--violet-color-text-primary);
	}
	.tab[aria-selected='true'] {
		border-block-end-color: var(--violet-color-control-selected-foreground);
		background: var(--violet-color-control-selected-background);
		color: var(--violet-color-control-selected-foreground);
		font-weight: var(--violet-weight-semibold);
	}
	.tab:focus-visible {
		outline: var(--violet-space-inline-hairline) solid var(--violet-color-focus-ring);
		outline-offset: var(--violet-space-inline-hairline);
	}
	.columns {
		display: grid;
		grid-template-columns: minmax(0, 1fr);
		gap: var(--violet-space-layout-page);
		align-items: start;
	}
	@container (min-inline-size: 720px) {
		.columns {
			grid-template-columns: minmax(0, 1fr) minmax(0, 2fr);
		}
	}
	.fields {
		display: grid;
		grid-template-columns: minmax(0, 1fr);
		gap: var(--violet-space-layout-panel);
	}
	/* Structured nested objects, arrays, and oneOf/anyOf unions. */
	.structured-group {
		display: grid;
		grid-template-columns: minmax(0, 1fr);
		gap: var(--violet-space-stack-group);
		padding: var(--violet-space-layout-panel);
		border: 1px solid var(--violet-color-border-strong);
		border-radius: var(--violet-radius-control);
		min-inline-size: 0;
	}
	.structured-group legend {
		padding-inline: var(--violet-space-inline-tight);
		font-size: var(--violet-type-label-size);
		line-height: var(--violet-type-label-line);
		font-weight: var(--violet-weight-semibold);
		color: var(--violet-color-text-primary);
	}
	.nested-fields,
	.array-rows,
	.union-branch {
		display: grid;
		grid-template-columns: minmax(0, 1fr);
		gap: var(--violet-space-stack-group);
		min-inline-size: 0;
	}
	.array-row {
		display: grid;
		grid-template-columns: minmax(0, 1fr);
		gap: var(--violet-space-stack-tight);
		padding: var(--violet-space-stack-group);
		border: 1px solid var(--violet-color-border-subtle);
		border-radius: var(--violet-radius-control);
		background: var(--violet-color-surface-subtle);
	}
	.array-row-field {
		min-inline-size: 0;
	}
	.array-row-controls,
	.array-actions {
		display: flex;
		flex-wrap: wrap;
		gap: var(--violet-space-inline-tight);
		align-items: center;
	}
	.field-help {
		font-size: var(--violet-type-caption-size);
		line-height: var(--violet-type-caption-line);
	}
	.field-error {
		color: var(--violet-color-state-danger-text);
		font-size: var(--violet-type-caption-size);
		line-height: var(--violet-type-caption-line);
		font-weight: var(--violet-weight-semibold);
	}
	.actions {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: var(--violet-space-inline-group);
		min-block-size: var(--violet-size-target-natural);
	}
	.result {
		display: grid;
		grid-template-columns: minmax(0, 1fr);
		gap: var(--violet-space-stack-group);
	}
	.labels {
		display: flex;
		flex-wrap: wrap;
		gap: var(--violet-space-stack-tight) var(--violet-space-inline-group);
		list-style: none;
		color: var(--violet-color-text-secondary);
		font-size: var(--violet-type-label-size);
		line-height: var(--violet-type-label-line);
	}
	.labels li {
		overflow-wrap: anywhere;
	}
	.output:empty {
		display: none;
	}
	.output {
		display: grid;
		grid-template-columns: minmax(0, 1fr);
		gap: var(--violet-space-stack-group);
		padding: var(--violet-space-layout-panel);
		border: 1px solid transparent;
		border-radius: var(--violet-radius-floating);
		background: var(--violet-color-surface-card);
		box-shadow: var(--violet-shadow-card);
		overflow: auto;
	}
	.output pre {
		margin: 0;
		font-family: var(--violet-font-family-mono);
		font-size: var(--violet-type-label-size);
		line-height: var(--violet-type-label-line);
		white-space: pre-wrap;
		overflow-wrap: anywhere;
	}
	/* History, activity, and capabilities cards. */
	.card-list {
		display: grid;
		grid-template-columns: minmax(0, 1fr);
		gap: var(--violet-space-stack-group);
		list-style: none;
	}
	.card-row {
		display: grid;
		grid-template-columns: minmax(0, 1fr);
		gap: var(--violet-space-stack-tight);
		padding: var(--violet-space-layout-panel);
		border: 1px solid var(--violet-color-border-subtle);
		border-radius: var(--violet-radius-control);
		background: var(--violet-color-surface-card);
	}
	.row-header {
		display: flex;
		flex-wrap: wrap;
		align-items: baseline;
		justify-content: space-between;
		gap: var(--violet-space-inline-group);
	}
	.row-meta {
		display: flex;
		flex-wrap: wrap;
		gap: var(--violet-space-stack-tight) var(--violet-space-inline-group);
		color: var(--violet-color-text-secondary);
		font-size: var(--violet-type-caption-size);
		line-height: var(--violet-type-caption-line);
	}
	.outcome-ok {
		color: var(--violet-color-state-success-text);
		font-weight: var(--violet-weight-semibold);
	}
	.outcome-error {
		color: var(--violet-color-state-danger-text);
		font-weight: var(--violet-weight-semibold);
	}
	.pill-list {
		display: flex;
		flex-wrap: wrap;
		gap: var(--violet-space-inline-tight);
		list-style: none;
	}
	.pill {
		padding: var(--violet-space-inline-hairline) var(--violet-space-inline-tight);
		border: 1px solid var(--violet-color-border-strong);
		border-radius: var(--violet-radius-round);
		background: var(--violet-color-surface-subtle);
		color: var(--violet-color-text-primary);
		font-size: var(--violet-type-caption-size);
		line-height: var(--violet-type-caption-line);
		overflow-wrap: anywhere;
	}
	/* The adapters' classes, under 'classes' styling (step 0b): state colors, and weight as well as color. */
	.afd-status-success {
		color: var(--violet-color-state-success-text);
	}
	.afd-status-failure {
		color: var(--violet-color-state-danger-text);
	}
	.afd-status-warning {
		color: var(--violet-color-state-warning-text);
	}
	.afd-status-info {
		color: var(--violet-color-text-secondary);
	}
	.afd-status-muted {
		color: var(--violet-color-text-muted);
	}
	.afd-status-neutral {
		color: inherit;
	}
	.afd-bold {
		font-weight: var(--violet-weight-semibold);
	}
	violet-text-field[invalid]::part(error-message),
	violet-text-area[invalid]::part(error-message),
	violet-checkbox[invalid]::part(error-message),
	violet-select[invalid]::part(error-message) {
		color: var(--violet-color-state-danger-text);
	}
	violet-text-field::part(label),
	violet-text-area::part(label),
	violet-select::part(label),
	violet-text-field::part(supporting-text),
	violet-text-area::part(supporting-text),
	violet-select::part(supporting-text),
	violet-text-field::part(error-message),
	violet-text-area::part(error-message),
	violet-checkbox::part(error-message),
	violet-select::part(error-message) {
		overflow-wrap: anywhere;
	}
	/* Two names differing only at the end must both be readable. */
	violet-option::part(label) {
		white-space: normal;
		overflow-wrap: anywhere;
	}
	violet-listbox::part(control):focus-visible {
		outline: var(--violet-space-inline-hairline) solid var(--violet-color-focus-ring);
		outline-offset: var(--violet-space-inline-hairline);
	}
	violet-listbox:focus-within violet-option[data-active]::part(control),
	violet-select violet-option[data-active]::part(control) {
		outline: var(--violet-space-inline-hairline) solid var(--violet-color-focus-ring);
		outline-offset: calc(-1 * var(--violet-space-inline-hairline));
	}
	violet-listbox violet-option[selected]::part(control) {
		border-inline-start: var(--violet-space-inline-hairline) solid var(--violet-color-control-selected-foreground);
		background: var(--violet-color-control-selected-background);
		color: var(--violet-color-control-selected-foreground);
	}
	.row-title {
		font-size: var(--violet-type-body-size);
		line-height: var(--violet-type-body-line);
		overflow-wrap: anywhere;
	}
	.row-flag {
		font-size: var(--violet-type-label-size);
		line-height: var(--violet-type-label-line);
	}
	@media (forced-colors: active) {
		:host,
		.secondary,
		.name,
		.failure,
		.confirmation-cue,
		.instance dt,
		.meta-list dt,
		.labels,
		.row-meta,
		.outcome-ok,
		.outcome-error,
		.field-error,
		.afd-status-success,
		.afd-status-failure,
		.afd-status-warning,
		.afd-status-info,
		.afd-status-muted {
			color: CanvasText;
		}
		/* Forced colors drops box-shadow, so the boundary comes back as a border. */
		.notice,
		.failure,
		.confirmation-cue,
		.output,
		.structured-group,
		.array-row,
		.card-row,
		.pill {
			border-color: CanvasText;
			background: Canvas;
		}
		.tab {
			color: ButtonText;
			background: Canvas;
		}
		.tab[aria-selected='true'] {
			border-block-end-color: Highlight;
			background: Highlight;
			color: HighlightText;
			forced-color-adjust: none;
		}
		.tab:focus-visible {
			outline-color: Highlight;
		}
		violet-text-field[invalid]::part(error-message),
		violet-text-area[invalid]::part(error-message),
		violet-checkbox[invalid]::part(error-message),
		violet-select[invalid]::part(error-message) {
			color: CanvasText;
		}
		/* violet-option keeps author colors here: only a selection is filled, as in loam-list. */
		violet-listbox violet-option::part(control) {
			border-color: transparent;
			background: Canvas;
			color: ButtonText;
		}
		violet-listbox violet-option::part(control):hover {
			border-color: ButtonText;
			background: Canvas;
		}
		violet-select violet-option[data-active]::part(control) {
			outline-color: Highlight;
		}
		.row-title,
		.row-flag {
			color: ButtonText;
		}
		violet-listbox violet-option[selected]::part(control),
		violet-listbox violet-option[selected]::part(control):hover {
			border-color: Highlight;
			background: Highlight;
			color: HighlightText;
		}
		violet-listbox violet-option[selected] .row-title,
		violet-listbox violet-option[selected] .row-flag {
			color: HighlightText;
		}
		violet-listbox::part(control):focus-visible,
		violet-listbox:focus-within violet-option[data-active]::part(control) {
			outline-color: Highlight;
		}
		violet-listbox:focus-within violet-option[selected][data-active]::part(control) {
			outline-color: HighlightText;
		}
	}
`;
