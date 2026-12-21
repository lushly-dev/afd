/**
 * @fileoverview What a rail or tab bar entry's button shares: `loam-app-entry`, `loam-section-entry` and
 * `loam-project-switcher`. One fragment, since all are in first paint (phase 2 specification, 2.4). Each
 * element adds its own rules after it; the tooltip is `loam-tooltip`'s (7.5).
 */

import { css } from '@lushly-dev/fast-element';

export const entryBase = css`
	:host {
		display: block;
		flex: none;
	}
	:host([variant='rail']) .label {
		position: absolute;
		inline-size: 1px;
		block-size: 1px;
		overflow: hidden;
		clip-path: inset(50%);
		white-space: nowrap;
	}
	:host([variant='tabbar']) .entry {
		flex-direction: column;
		padding-inline: var(--violet-space-inline-group);
	}
	.entry:not([aria-disabled]):hover {
		background: var(--violet-color-action-secondary-hover);
		color: var(--violet-color-text-primary);
	}
	.entry {
		box-sizing: border-box;
		display: inline-flex;
		align-items: center;
		justify-content: center;
		gap: var(--violet-space-inline-hairline);
		min-inline-size: var(--violet-size-target-comfortable);
		min-block-size: var(--violet-size-target-comfortable);
		padding: var(--violet-space-inline-hairline);
		border: 1px solid transparent;
		border-radius: var(--violet-radius-control);
		background: transparent;
		color: var(--violet-color-text-secondary);
		font: inherit;
		font-size: var(--violet-type-label-size);
		line-height: var(--violet-type-label-line);
		font-weight: var(--violet-type-label-weight);
	}
	.entry violet-icon {
		--violet-icon-size: var(--violet-type-body-line);
	}
	.entry:focus-visible {
		outline: var(--violet-shell-size-focus) solid var(--violet-color-focus-ring);
		outline-offset: calc(-1 * var(--violet-shell-size-focus));
	}
	@media (forced-colors: active) {
		.entry {
			color: ButtonText;
		}
		.entry:focus-visible {
			outline-color: Highlight;
		}
	}
`;
