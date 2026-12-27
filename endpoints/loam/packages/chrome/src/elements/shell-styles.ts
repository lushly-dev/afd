/**
 * @fileoverview `loam-shell`'s stylesheet: the grid that places the parts, and how each layout class
 * moves them (phase 0 specification, sections 5 and 7). Pixel sizes from state arrive only as the
 * shell's state properties.
 */

import { css } from '@lushly-dev/fast-element';

export const styles = css`
	:host {
		display: grid;
		box-sizing: border-box;
		inline-size: 100%;
		block-size: 100dvh;
		overflow: hidden;
		background: var(--violet-color-surface-subtle);
		color: var(--violet-color-text-primary);
		font-family: var(--violet-font-family-body);
		font-size: var(--violet-type-body-size);
		line-height: var(--violet-type-body-line);
		font-weight: var(--violet-type-body-weight);
		grid-template-columns: auto auto minmax(0, 1fr) auto auto;
		grid-template-rows: auto minmax(0, 1fr) auto auto auto;
	}
	:host([data-panel='inline']) {
		grid-template-rows:
			auto minmax(var(--violet-shell-size-panel-min), 1fr) minmax(0, var(--_panel-height))
			auto auto;
	}
	:host([data-panel='maximized']) {
		grid-template-rows: auto 0 minmax(0, 1fr) auto auto;
	}
	loam-titlebar {
		grid-column: 1 / -1;
		grid-row: 1;
		z-index: var(--violet-z-index-popover);
	}
	:host([data-sidebar='inline']) loam-sidebar:has(> loam-documents-sidebar, > loam-empty-state:not([hidden]))::part(header) {
		display: none;
	}
	loam-rail {
		grid-column: 1;
		grid-row: 2 / 4;
	}
	loam-sidebar {
		grid-column: 2;
		grid-row: 2 / 4;
		inline-size: var(--_sidebar-width);
	}
	loam-main {
		grid-column: 3;
		grid-row: 2;
	}
	:host([data-panel='maximized']) loam-main {
		overflow: hidden;
		padding-block: 0;
	}
	loam-panel {
		grid-column: 3;
		grid-row: 3;
	}
	loam-inspector {
		grid-column: 4;
		grid-row: 2 / 4;
		inline-size: var(--_inspector-width);
	}
	loam-agents {
		grid-column: 5;
		grid-row: 2 / 4;
		inline-size: var(--_agents-width);
	}
	loam-statusbar {
		grid-column: 1 / -1;
		grid-row: 4;
	}
	loam-tabbar {
		grid-column: 1 / -1;
		grid-row: 5;
	}
	:host([data-sidebar='overlay']) loam-sidebar {
		grid-column: 3;
		justify-self: start;
		inline-size: min(var(--_sidebar-width), 85vw);
	}
	:host([data-inspector='overlay']) loam-inspector {
		grid-column: 3;
		justify-self: end;
		inline-size: min(var(--_inspector-width), 85vw);
	}
	:host([data-agents='overlay']) loam-agents {
		grid-column: 3 / -1;
		justify-self: end;
		inline-size: min(var(--_agents-over, var(--_agents-width)), 85vw);
	}
	/* Beside each other, both fit the window: the pane leaves the inspector its least width, and it takes the rest. */
	:host([data-agents='overlay'][data-inspector='overlay']) {
		--_agents-over: min(
			var(--_agents-width),
			100vw - var(--violet-shell-size-inspector-min)
		);
	}
	:host([data-agents='overlay'][data-inspector='overlay']) loam-inspector {
		margin-inline-end: var(--_agents-over);
		max-inline-size: calc(100vw - var(--_agents-over));
	}
	:host([data-panel='sheet']) loam-panel {
		grid-column: 1 / -1;
		grid-row: 2;
		align-self: end;
		block-size: clamp(40dvh, var(--_panel-height), 80dvh);
	}
	.announce {
		position: absolute;
		inline-size: 1px;
		block-size: 1px;
		overflow: hidden;
		clip-path: inset(50%);
		white-space: nowrap;
	}
	@media (forced-colors: active) {
		:host {
			background: Canvas;
			color: CanvasText;
		}
	}
`;
