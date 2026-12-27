/**
 * @fileoverview The styles of a project's review (`project-review.ts`; design.md's component list), in its chunk.
 */

import { css } from '@lushly-dev/fast-element';

export const reviewStyles = css`
	:host {
		display: grid;
		gap: var(--violet-space-layout-page);
		min-inline-size: 0;
	}
	[hidden] {
		display: none !important;
	}
	.top {
		display: flex;
		align-items: center;
		gap: var(--violet-space-layout-panel);
	}
	.ring:empty {
		display: none;
	}
	.ring div {
		position: relative;
		display: grid;
		place-items: center;
		inline-size: calc(var(--violet-type-body-size) * 5);
		block-size: calc(var(--violet-type-body-size) * 5);
		font-variant-numeric: tabular-nums;
	}
	.ring svg {
		position: absolute;
		inset: 0;
		fill: none;
		stroke-width: 8;
		transform: rotate(-90deg);
	}
	.story {
		display: grid;
		gap: var(--violet-space-stack-tight);
		min-inline-size: 0;
	}
	p,
	h2,
	h3 {
		margin: 0;
		overflow-wrap: anywhere;
	}
	h2 {
		font-size: var(--violet-type-heading-section-size);
		line-height: var(--violet-type-heading-section-line);
		font-weight: var(--violet-type-heading-section-weight);
	}
	h3 {
		font-size: inherit;
		font-weight: inherit;
	}
	section {
		display: grid;
		gap: var(--violet-space-stack-group);
		min-inline-size: 0;
	}
	ul {
		display: grid;
		margin: 0;
		padding: 0;
		list-style: none;
	}
	.muted,
	.word,
	.by,
	.what p,
	time {
		color: var(--violet-color-text-secondary);
		font-size: var(--violet-type-label-size);
		line-height: var(--violet-type-label-line);
	}
	.failure {
		color: var(--violet-color-state-danger-text);
	}
	.tools {
		display: flex;
		flex-wrap: wrap;
		gap: var(--violet-space-inline-tight);
	}
	a,
	.told {
		color: var(--violet-color-text-primary);
		text-decoration: underline;
		text-underline-offset: var(--violet-space-inline-hairline);
		border-radius: var(--violet-radius-inset);
		overflow-wrap: anywhere;
	}
	.told {
		display: inline;
		padding: 0;
		border: 0;
		background: none;
		font: inherit;
		text-align: start;
		cursor: pointer;
	}
	:is(a, .told):hover {
		text-decoration-thickness: var(--violet-space-inline-hairline);
	}
	:is(a, .told, .part, select):focus-visible {
		outline: var(--violet-shell-size-focus) solid var(--violet-color-focus-ring);
		outline-offset: var(--violet-space-inline-hairline);
	}
	.part,
	.rows li {
		display: grid;
		align-items: center;
		gap: var(--violet-space-inline-group);
		padding-block: var(--violet-space-stack-tight);
		padding-inline: var(--violet-space-inline-tight);
		margin-inline: calc(-1 * var(--violet-space-inline-tight));
		border-radius: var(--violet-radius-control);
	}
	.part {
		grid-template-columns: auto minmax(0, 1fr) auto auto;
		inline-size: calc(100% + 2 * var(--violet-space-inline-tight));
		min-block-size: var(--violet-size-target-natural);
		border: 0;
		background: none;
		color: inherit;
		font: inherit;
		text-align: start;
		cursor: pointer;
	}
	.part:hover,
	.rows li:is(:hover, :focus-within) {
		background: var(--violet-color-surface-subtle);
	}
	.title {
		overflow-wrap: anywhere;
	}
	.word {
		text-align: end;
		overflow-wrap: anywhere;
	}
	.mark,
	.turn,
	.part violet-icon {
		--violet-icon-size: var(--violet-type-body-line);
		inline-size: var(--violet-type-body-line);
		block-size: var(--violet-type-body-line);
		fill: none;
		stroke: currentcolor;
		stroke-width: 1.5;
		stroke-linecap: round;
		stroke-linejoin: round;
		color: var(--violet-color-text-secondary);
	}
	[aria-expanded='true'] .turn {
		transform: rotate(180deg);
	}
	.ring svg {
		stroke: var(--violet-color-border-strong);
	}
	.ring .ready,
	.mark.ready {
		color: var(--violet-color-state-success-text);
		stroke: currentcolor;
	}
	.ring .waiting,
	.mark.waiting {
		color: var(--violet-color-state-warning-text);
		stroke: currentcolor;
	}
	.ring .begun {
		stroke: var(--violet-color-text-secondary);
	}
	.in {
		display: grid;
		gap: var(--violet-space-stack-group);
		padding-block: var(--violet-space-stack-tight) var(--violet-space-stack-group);
		padding-inline-start: calc(var(--violet-type-body-line) + var(--violet-space-inline-group));
	}
	.work li {
		display: grid;
		grid-template-columns: minmax(0, 1fr) auto auto;
		align-items: center;
		gap: var(--violet-space-inline-group);
		min-block-size: var(--violet-size-target-natural);
	}
	.work a {
		justify-self: start;
		min-block-size: var(--violet-size-target-compact);
	}
	select {
		max-inline-size: calc(var(--violet-type-label-size) * 12);
		min-block-size: var(--violet-size-target-compact);
		border: 1px solid var(--violet-color-field-border);
		border-radius: var(--violet-radius-control);
		background: var(--violet-color-field-background);
		color: var(--violet-color-field-text);
		font: inherit;
		font-size: var(--violet-type-label-size);
	}
	.rows li {
		position: relative;
		grid-template-columns: auto minmax(0, 1fr) auto;
	}
	.what {
		min-inline-size: 0;
		overflow-wrap: anywhere;
	}
	time {
		text-align: end;
		font-variant-numeric: tabular-nums;
	}
	/* The whole row is the link. */
	.whole {
		text-decoration: none;
	}
	.whole::after {
		content: '';
		position: absolute;
		inset: 0;
		border-radius: var(--violet-radius-control);
	}
	.whole:hover {
		text-decoration: underline;
	}
	.whole:focus-visible {
		outline: none;
	}
	.whole:focus-visible::after {
		outline: var(--violet-shell-size-focus) solid var(--violet-color-focus-ring);
		outline-offset: var(--violet-space-inline-hairline);
	}
	form,
	.row {
		display: grid;
		gap: var(--violet-space-stack-group);
	}
	form ol {
		display: grid;
		gap: var(--violet-space-stack-group);
		margin: 0;
		padding: 0;
		list-style: none;
	}
	.row {
		grid-template-columns: minmax(0, 1fr) auto;
		align-items: end;
		gap: var(--violet-space-inline-group);
	}
	.row label {
		display: inline-flex;
		align-items: center;
		gap: var(--violet-space-inline-tight);
		min-block-size: var(--violet-size-target-natural);
	}
	@media (max-width: 640px) {
		:host {
			gap: var(--violet-space-stack-section);
		}
		.top {
			align-items: start;
		}
		.row,
		.work li {
			grid-template-columns: minmax(0, 1fr);
			gap: var(--violet-space-stack-tight);
		}
		.part {
			grid-template-columns: auto minmax(0, 1fr) auto;
		}
		.word {
			grid-column: 2;
			grid-row: 2;
			text-align: start;
		}
	}
	@media (forced-colors: active) {
		a,
		.told {
			color: LinkText;
		}
		:is(a, .told, .part, select):focus-visible,
		.whole:focus-visible::after {
			outline-color: Highlight;
		}
		.muted,
		.word,
		.by,
		.what p,
		.failure,
		time,
		.mark,
		.turn {
			color: CanvasText;
		}
		.ring svg {
			stroke: GrayText;
		}
		.ring .ready {
			stroke: CanvasText;
		}
	}
`;
