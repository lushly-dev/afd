/**
 * @fileoverview Styles for `loam-batch-review` (Mail step F9, section 5): tokens only,
 * logical properties, forced-colors marks, and reduced-motion rules.
 */

import { css } from '@lushly-dev/fast-element';
import { actionButton } from './action-styles.js';

export const styles = css`
	${actionButton}

	:host {
		display: block;
		color: var(--violet-color-text-primary);
		font-family: var(--violet-font-family-body);
		font-size: var(--violet-type-body-size);
		line-height: var(--violet-type-body-line);
		font-weight: var(--violet-type-body-weight);
	}
	:host([disabled]) {
		opacity: 0.55;
		pointer-events: none;
	}
	[hidden] {
		display: none;
	}
	.batch-review {
		display: grid;
		gap: var(--violet-space-stack-section);
		padding: var(--violet-space-layout-panel);
		background: var(--violet-color-surface-page);
	}
	.content {
		display: grid;
		gap: var(--violet-space-stack-section);
	}
	.loading-text {
		margin: 0;
		color: var(--violet-color-text-secondary);
	}
	.summary-bar {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		justify-content: space-between;
		gap: var(--violet-space-inline-group);
		padding-block-end: var(--violet-space-stack-group);
		border-block-end: 1px solid var(--violet-color-border-subtle);
	}
	.summary-text {
		margin: 0;
		color: var(--violet-color-text-primary);
	}
	.live-status {
		min-block-size: var(--violet-type-caption-line);
		color: var(--violet-color-text-secondary);
		font-size: var(--violet-type-caption-size);
		line-height: var(--violet-type-caption-line);
		font-weight: var(--violet-type-caption-weight);
	}
	.live-status:empty {
		display: none;
	}
	.live-alert {
		padding: var(--violet-space-stack-group) var(--violet-space-inline-group);
		border: 1px solid var(--violet-color-border-strong);
		border-radius: var(--violet-radius-control);
		background: var(--violet-color-surface-card);
		color: var(--violet-color-text-primary);
		font-size: var(--violet-type-body-size);
		line-height: var(--violet-type-body-line);
	}
	.live-alert[data-tone='warning'] {
		border-color: var(--violet-color-state-warning-border);
		background: var(--violet-color-state-warning-background);
		color: var(--violet-color-state-warning-text);
	}
	.live-alert[data-tone='danger'] {
		border-color: var(--violet-color-state-danger-border);
		background: var(--violet-color-state-danger-background);
		color: var(--violet-color-state-danger-text);
	}
	.section-heading {
		margin: 0 0 var(--violet-space-stack-group);
		font-family: var(--violet-font-family-heading);
		font-size: var(--violet-type-heading-section-size);
		line-height: var(--violet-type-heading-section-line);
		font-weight: var(--violet-type-heading-section-weight);
		color: var(--violet-color-text-primary);
	}
	.shared-fields {
		display: grid;
		gap: var(--violet-space-stack-group);
		padding: var(--violet-space-layout-panel);
		border: 1px solid var(--violet-color-border-subtle);
		border-radius: var(--violet-radius-control);
		background: var(--violet-color-surface-card);
	}
	.field-block {
		display: grid;
		gap: var(--violet-space-stack-tight);
	}
	.field-head {
		display: flex;
		flex-wrap: wrap;
		align-items: baseline;
		gap: var(--violet-space-inline-group);
	}
	.field-label {
		font-size: var(--violet-type-label-size);
		line-height: var(--violet-type-label-line);
		font-weight: var(--violet-type-label-weight);
		color: var(--violet-color-text-primary);
	}
	.field-source {
		font-size: var(--violet-type-caption-size);
		line-height: var(--violet-type-caption-line);
		font-weight: var(--violet-type-caption-weight);
		color: var(--violet-color-text-secondary);
	}
	.field-text {
		margin: 0;
		white-space: pre-wrap;
		overflow-wrap: anywhere;
		color: var(--violet-color-text-primary);
	}
	.items-section {
		display: grid;
		gap: var(--violet-space-stack-group);
	}
	.items-toolbar {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		justify-content: space-between;
		gap: var(--violet-space-inline-group);
	}
	.filter-toggle {
		display: inline-flex;
		align-items: center;
		gap: var(--violet-space-inline-tight);
		min-block-size: var(--violet-size-target-natural);
		cursor: pointer;
		font-size: var(--violet-type-label-size);
		line-height: var(--violet-type-label-line);
		font-weight: var(--violet-type-label-weight);
	}
	.filter-toggle input[type='checkbox'] {
		inline-size: var(--violet-size-target-compact);
		block-size: var(--violet-size-target-compact);
		margin: 0;
		accent-color: var(--violet-color-control-selected-foreground);
		cursor: pointer;
	}
	.filter-toggle input[type='checkbox']:focus-visible {
		outline: var(--violet-shell-size-focus) solid var(--violet-color-focus-ring);
		outline-offset: var(--violet-space-inline-hairline);
	}
	.diff-nav {
		display: flex;
		flex-wrap: wrap;
		gap: var(--violet-space-inline-tight);
	}
	.workspace {
		display: grid;
		grid-template-columns: minmax(0, 1fr) minmax(0, 1.2fr);
		gap: var(--violet-space-layout-panel);
		align-items: start;
	}
	@media (max-width: 639px) {
		.workspace {
			grid-template-columns: minmax(0, 1fr);
		}
	}
	.list-column {
		min-inline-size: 0;
	}
	.item-list {
		--violet-listbox-min-inline-size: 0;
		--violet-listbox-max-block-size: calc(var(--violet-shell-size-panel-default) * 1.5);
	}
	violet-listbox::part(control):focus-visible {
		outline: var(--violet-shell-size-focus) solid var(--violet-color-focus-ring);
		outline-offset: var(--violet-space-inline-hairline);
	}
	violet-listbox:focus-within violet-option[data-active]::part(control) {
		outline: var(--violet-shell-size-focus) solid var(--violet-color-focus-ring);
		outline-offset: calc(-1 * var(--violet-shell-size-focus));
	}
	violet-option[selected]::part(control) {
		border-inline-start: var(--violet-space-inline-hairline) solid
			var(--violet-color-control-selected-foreground);
		background: var(--violet-color-control-selected-background);
		color: var(--violet-color-control-selected-foreground);
	}
	.row-inner {
		display: flex;
		align-items: center;
		gap: var(--violet-space-inline-group);
		min-block-size: var(--violet-size-target-natural);
		inline-size: 100%;
	}
	.row-check {
		display: inline-flex;
		align-items: center;
		justify-content: center;
		flex: none;
		inline-size: var(--violet-type-body-line);
		block-size: var(--violet-type-body-line);
		border: 1px solid var(--violet-color-field-border);
		border-radius: var(--violet-radius-inset);
		font-size: var(--violet-type-caption-size);
		line-height: var(--violet-type-caption-line);
	}
	.row-check[data-checked='true'] {
		border-color: var(--violet-color-control-selected-foreground);
		background: var(--violet-color-control-selected-background);
		color: var(--violet-color-control-selected-foreground);
	}
	.row-check[data-choosable='false'] {
		opacity: 0.55;
	}
	.row-main {
		display: flex;
		flex-wrap: wrap;
		align-items: baseline;
		gap: var(--violet-space-inline-tight) var(--violet-space-inline-group);
		min-inline-size: 0;
		flex: 1;
	}
	.row-title {
		font-size: var(--violet-type-body-size);
		line-height: var(--violet-type-body-line);
		color: var(--violet-color-text-primary);
	}
	.row-meta {
		font-size: var(--violet-type-caption-size);
		line-height: var(--violet-type-caption-line);
		color: var(--violet-color-text-secondary);
	}
	.row-warning {
		font-size: var(--violet-type-caption-size);
		line-height: var(--violet-type-caption-line);
		color: var(--violet-color-state-warning-text);
	}
	.detail-pane {
		display: grid;
		gap: var(--violet-space-stack-group);
		padding: var(--violet-space-layout-panel);
		border: 1px solid var(--violet-color-border-subtle);
		border-radius: var(--violet-radius-control);
		background: var(--violet-color-surface-card);
		max-block-size: calc(var(--violet-shell-size-panel-default) * 1.5);
		overflow: auto;
	}
	.detail-header {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		justify-content: space-between;
		gap: var(--violet-space-inline-group);
		padding-block-end: var(--violet-space-stack-tight);
		border-block-end: 1px solid var(--violet-color-border-subtle);
	}
	.detail-title {
		margin: 0;
		font-size: var(--violet-type-label-size);
		line-height: var(--violet-type-label-line);
		font-weight: var(--violet-type-label-weight);
	}
	.detail-meta {
		margin: 0;
		font-size: var(--violet-type-caption-size);
		line-height: var(--violet-type-caption-line);
		color: var(--violet-color-text-secondary);
	}
	.detail-warning {
		margin: 0;
		color: var(--violet-color-state-warning-text);
		font-size: var(--violet-type-label-size);
		line-height: var(--violet-type-label-line);
	}
	.detail-actions {
		display: flex;
		flex-wrap: wrap;
		gap: var(--violet-space-inline-tight);
	}
	.before-after {
		display: grid;
		grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
		gap: var(--violet-space-layout-panel);
	}
	@media (max-width: 639px) {
		.before-after {
			grid-template-columns: minmax(0, 1fr);
		}
	}
	.before-after-col {
		display: grid;
		gap: var(--violet-space-stack-tight);
		align-content: start;
	}
	.col-heading {
		margin: 0;
		font-size: var(--violet-type-label-size);
		line-height: var(--violet-type-label-line);
		font-weight: var(--violet-type-label-weight);
		color: var(--violet-color-text-secondary);
	}
	.diff-note {
		margin: 0;
		font-size: var(--violet-type-caption-size);
		line-height: var(--violet-type-caption-line);
		color: var(--violet-color-text-secondary);
	}
	ins.diff-add {
		color: var(--violet-color-state-success-text);
		text-decoration: underline;
	}
	del.diff-del {
		color: var(--violet-color-state-danger-text);
		text-decoration: line-through;
	}
	.sr-only {
		position: absolute;
		inline-size: 1px;
		block-size: 1px;
		padding: 0;
		margin: -1px;
		overflow: hidden;
		clip-path: inset(50%);
		white-space: nowrap;
		border: 0;
	}
	.facts-list {
		display: grid;
		gap: var(--violet-space-stack-tight);
		padding-block-start: var(--violet-space-stack-group);
		border-block-start: 1px solid var(--violet-color-border-subtle);
	}
	.plan-list {
		display: grid;
		gap: var(--violet-space-stack-tight);
		margin: 0;
		padding-inline-start: var(--violet-space-layout-page);
		color: var(--violet-color-text-primary);
	}
	.actions-bar {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		justify-content: space-between;
		gap: var(--violet-space-inline-group);
		padding-block-start: var(--violet-space-stack-group);
		border-block-start: 1px solid var(--violet-color-border-subtle);
	}
	.primary-group {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: var(--violet-space-inline-group);
	}
	.primary-note {
		font-size: var(--violet-type-caption-size);
		line-height: var(--violet-type-caption-line);
		color: var(--violet-color-text-secondary);
	}
	.primary-note[data-invalid='true'] {
		color: var(--violet-color-state-danger-text);
	}
	.secondary-group {
		display: flex;
		flex-wrap: wrap;
		gap: var(--violet-space-inline-tight);
	}

	@media (forced-colors: active) {
		.shared-fields,
		.detail-pane,
		.live-alert,
		.live-alert[data-tone] {
			border-color: CanvasText;
			background: Canvas;
			color: CanvasText;
		}
		.row-check {
			border-color: ButtonText;
			background: Canvas;
			color: ButtonText;
		}
		.row-check[data-checked='true'] {
			forced-color-adjust: none;
			border-color: SelectedItem;
			background: SelectedItem;
			color: SelectedItemText;
		}
		.row-check[data-choosable='false'] {
			border-color: GrayText;
			color: GrayText;
		}
		ins.diff-add,
		del.diff-del {
			color: CanvasText;
		}
		violet-option::part(control) {
			border-color: transparent;
			background: Canvas;
			color: ButtonText;
		}
		violet-option[selected]::part(control) {
			border-color: Highlight;
			background: Highlight;
			color: HighlightText;
		}
		violet-option[selected] .row-title,
		violet-option[selected] .row-meta,
		violet-option[selected] .row-warning {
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
