/**
 * @fileoverview Token-only CSS styles for `health-dashboard-main`.
 * Every color, length (other than 0 and 1px), font, radius, shadow, and motion duration
 * uses `@lushly-dev/loam-theme` contract tokens (`--violet-*`), with full forced-colors
 * and reduced-motion support.
 */
import { css } from '@lushly-dev/fast-element';

export const healthStyles = css`
	:host {
		display: grid;
		align-content: start;
		gap: var(--violet-space-stack-section);
		padding: var(--violet-space-layout-page);
		box-sizing: border-box;
		min-block-size: 100%;
		background: var(--violet-color-surface-page);
		color: var(--violet-color-text-primary);
		font-family: var(--violet-font-family-body);
		font-size: var(--violet-type-body-size);
		line-height: var(--violet-type-body-line);
		font-weight: var(--violet-type-body-weight);
	}
	[hidden] {
		display: none;
	}
	h1,
	h2,
	h3,
	p,
	ul,
	dl,
	dd {
		margin: 0;
	}
	h1 {
		font-family: var(--violet-font-family-heading);
		font-size: var(--violet-type-heading-page-size);
		line-height: var(--violet-type-heading-page-line);
		font-weight: var(--violet-type-heading-page-weight);
	}
	h2 {
		font-family: var(--violet-font-family-heading);
		font-size: var(--violet-type-heading-section-size);
		line-height: var(--violet-type-heading-section-line);
		font-weight: var(--violet-type-heading-section-weight);
	}
	h3 {
		font-family: var(--violet-font-family-body);
		font-size: var(--violet-type-label-size);
		line-height: var(--violet-type-label-line);
		font-weight: var(--violet-type-label-weight);
		color: var(--violet-color-text-secondary);
	}
	code,
	.mono {
		font-family: var(--violet-font-family-mono);
		font-size: var(--violet-type-label-size);
		line-height: var(--violet-type-label-line);
		font-weight: var(--violet-type-label-weight);
		overflow-wrap: anywhere;
	}
	.page-header {
		display: grid;
		gap: var(--violet-space-stack-tight);
	}
	.subtitle,
	.meta {
		color: var(--violet-color-text-secondary);
		font-size: var(--violet-type-caption-size);
		line-height: var(--violet-type-caption-line);
		font-weight: var(--violet-type-caption-weight);
	}
	.card,
	.section-card {
		display: grid;
		gap: var(--violet-space-stack-group);
		padding: var(--violet-space-layout-panel);
		border: 1px solid var(--violet-color-border-subtle);
		border-radius: var(--violet-radius-control);
		background: var(--violet-color-surface-card);
		box-shadow: var(--violet-shadow-card);
	}
	.section-header {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		justify-content: space-between;
		gap: var(--violet-space-inline-group);
	}
	.row {
		display: flex;
		flex-wrap: wrap;
		align-items: end;
		gap: var(--violet-space-inline-group);
	}
	.actions-row {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: var(--violet-space-inline-tight);
	}
	.file-input {
		position: absolute;
		inline-size: 1px;
		block-size: 1px;
		overflow: hidden;
		clip-path: inset(50%);
	}
	.status-banner,
	.error-banner {
		padding: var(--violet-space-stack-tight) var(--violet-space-inline-group);
		border-radius: var(--violet-radius-control);
		font-size: var(--violet-type-label-size);
		line-height: var(--violet-type-label-line);
		font-weight: var(--violet-type-label-weight);
	}
	.status-banner {
		border: 1px solid var(--violet-color-border-subtle);
		background: var(--violet-color-surface-subtle);
		color: var(--violet-color-text-primary);
	}
	.error-banner {
		border: 1px solid var(--violet-color-state-danger-border);
		background: var(--violet-color-state-danger-background);
		color: var(--violet-color-state-danger-text);
	}
	.status-banner:empty,
	.error-banner:empty {
		position: absolute;
		inline-size: 1px;
		block-size: 1px;
		padding: 0;
		margin: 0;
		border: 0;
		overflow: hidden;
		clip-path: inset(50%);
		white-space: nowrap;
	}
	.report-list {
		display: grid;
		gap: var(--violet-space-stack-tight);
		padding: 0;
		list-style: none;
	}
	.report-item {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		justify-content: space-between;
		gap: var(--violet-space-inline-group);
		padding: var(--violet-space-stack-group) var(--violet-space-layout-panel);
		border: 1px solid var(--violet-color-border-subtle);
		border-radius: var(--violet-radius-control);
		background: var(--violet-color-surface-page);
	}
	.report-item[data-selected='true'] {
		background: var(--violet-color-surface-selected);
		border-color: var(--violet-color-control-selected-border);
		border-inline-start: var(--violet-space-inline-hairline) solid
			var(--violet-color-control-selected-foreground);
	}
	.report-info {
		display: grid;
		gap: var(--violet-space-stack-tight);
		min-inline-size: 0;
	}
	.report-title-row {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: var(--violet-space-inline-tight);
	}
	.report-title {
		font-size: var(--violet-type-body-size);
		line-height: var(--violet-type-body-line);
		font-weight: var(--violet-weight-semibold);
		overflow-wrap: anywhere;
	}
	.verdict-card {
		display: grid;
		gap: var(--violet-space-stack-tight);
		padding: var(--violet-space-layout-panel);
		border: 1px solid var(--violet-color-border-subtle);
		border-radius: var(--violet-radius-control);
		background: var(--violet-color-surface-subtle);
	}
	.verdict-card[data-state='passed'] {
		border-color: var(--violet-color-state-success-border);
		background: var(--violet-color-state-success-background);
		color: var(--violet-color-state-success-text);
	}
	.verdict-card[data-state='not-passed'] {
		border-color: var(--violet-color-state-danger-border);
		background: var(--violet-color-state-danger-background);
		color: var(--violet-color-state-danger-text);
	}
	.verdict-card[data-state='no-required-checks'] {
		border-color: var(--violet-color-state-warning-border);
		background: var(--violet-color-state-warning-background);
		color: var(--violet-color-state-warning-text);
	}
	.verdict-heading {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: var(--violet-space-inline-group);
	}
	.verdict-reasons {
		display: grid;
		gap: var(--violet-space-stack-tight);
		padding-inline-start: var(--violet-space-layout-page);
	}
	.privacy-note {
		padding: var(--violet-space-stack-tight) var(--violet-space-inline-group);
		border: 1px solid var(--violet-color-border-subtle);
		border-radius: var(--violet-radius-control);
		background: var(--violet-color-surface-subtle);
		color: var(--violet-color-text-primary);
		font-size: var(--violet-type-caption-size);
		line-height: var(--violet-type-caption-line);
		font-weight: var(--violet-type-caption-weight);
	}
	.privacy-note[data-local-paths='true'] {
		border-color: var(--violet-color-state-warning-border);
		background: var(--violet-color-state-warning-background);
		color: var(--violet-color-state-warning-text);
	}
	.summary-grid {
		display: flex;
		flex-wrap: wrap;
		gap: var(--violet-space-inline-group);
		padding: 0;
		list-style: none;
	}
	.summary-item {
		display: inline-flex;
		align-items: center;
		gap: var(--violet-space-inline-tight);
		padding: var(--violet-space-stack-tight) var(--violet-space-inline-group);
		border: 1px solid var(--violet-color-border-subtle);
		border-radius: var(--violet-radius-control);
		background: var(--violet-color-surface-page);
	}
	.summary-count {
		font-family: var(--violet-font-family-mono);
		font-size: var(--violet-type-label-size);
		line-height: var(--violet-type-label-line);
		font-weight: var(--violet-weight-semibold);
	}
	.controls {
		display: flex;
		flex-wrap: wrap;
		align-items: end;
		gap: var(--violet-space-inline-group);
	}
	.table-wrap {
		overflow-x: auto;
		border: 1px solid var(--violet-color-border-subtle);
		border-radius: var(--violet-radius-control);
		background: var(--violet-color-surface-page);
	}
	.table-wrap:focus-visible,
	button:focus-visible {
		outline: var(--violet-size-focus-ring-width) solid var(--violet-color-focus-ring);
		outline-offset: var(--violet-space-inline-hairline);
	}
	table {
		inline-size: 100%;
		border-collapse: collapse;
		text-align: start;
	}
	th,
	td {
		padding-block: var(--violet-space-stack-tight);
		padding-inline: var(--violet-space-inline-group);
		border-block-end: 1px solid var(--violet-color-border-subtle);
		vertical-align: top;
	}
	thead th {
		background: var(--violet-color-surface-subtle);
		color: var(--violet-color-text-secondary);
		font-size: var(--violet-type-label-size);
		line-height: var(--violet-type-label-line);
		font-weight: var(--violet-type-label-weight);
	}
	tbody th {
		font-weight: var(--violet-weight-medium);
		text-align: start;
	}
	tbody tr:last-child th,
	tbody tr:last-child td {
		border-block-end: 0;
	}
	.evidence-list {
		display: grid;
		gap: var(--violet-space-stack-tight);
	}
	.evidence-item dt {
		color: var(--violet-color-text-secondary);
		font-size: var(--violet-type-caption-size);
		line-height: var(--violet-type-caption-line);
		font-weight: var(--violet-weight-medium);
	}
	.no-match {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		justify-content: space-between;
		gap: var(--violet-space-inline-group);
		padding: var(--violet-space-layout-panel);
		border: 1px solid var(--violet-color-border-subtle);
		border-radius: var(--violet-radius-control);
		background: var(--violet-color-surface-subtle);
	}
	@media (prefers-reduced-motion: reduce) {
		* {
			transition-duration: var(--violet-duration-fast);
		}
	}
	@media (forced-colors: active) {
		:host,
		.card,
		.section-card,
		.report-item,
		.verdict-card,
		.privacy-note,
		.summary-item,
		.table-wrap,
		.status-banner,
		.error-banner,
		.no-match {
			background: Canvas;
			color: CanvasText;
			border-color: CanvasText;
		}
		.report-item[data-selected='true'] {
			border-color: Highlight;
			border-inline-start-color: Highlight;
		}
		.subtitle,
		.meta,
		h3,
		thead th,
		.evidence-item dt {
			color: CanvasText;
		}
	}
`;
