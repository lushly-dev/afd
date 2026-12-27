/**
 * @fileoverview `loam-editor-area`: main's region "Documents" when the documents section shows (documents
 * specification, 5.1 and 5.8): its groups as columns of equal width, slotted, inside main's one F6 stop. The
 * page's `h1` is the active document's title, visually hidden, so an editor needs no `h1` of its own. With no
 * tab open it is hidden, region and heading too, and the documents section's list has main (5.1).
 */

import { attr, css, FASTElement, html, observable } from '@lushly-dev/fast-element';

const template = html<LoamEditorArea>`
	<section class="area" aria-label="Documents" ?hidden="${(x) => x.empty}">
		<h1 id="heading" class="hidden-heading">${(x) => x.heading || 'Documents'}</h1>
		<div class="groups"><slot></slot></div>
	</section>
`;

const styles = css`
	:host {
		display: flex;
		flex: 1 1 auto;
		flex-direction: column;
		min-block-size: 0;
		color: var(--violet-color-text-primary);
	}
	:host([hidden]),
	:host([empty]),
	[hidden] {
		display: none;
	}
	.area:not([hidden]) {
		display: flex;
		flex: 1 1 auto;
		flex-direction: column;
		min-block-size: 0;
	}
	/* Visually hidden, read by assistive technology: the page's heading is the document's title. */
	.hidden-heading {
		position: absolute;
		inline-size: 1px;
		block-size: 1px;
		margin: 0;
		overflow: hidden;
		clip-path: inset(50%);
		white-space: nowrap;
	}
	.groups {
		display: grid;
		flex: 1 1 auto;
		grid-auto-flow: column;
		grid-auto-columns: minmax(0, 1fr);
		min-block-size: 0;
	}
	/* Between groups: not before the first live one, whatever a held group before it is (G-N7). */
	::slotted(loam-editor-group:not([data-lead]):not([data-held])) {
		border-inline-start: 1px solid var(--violet-color-border-subtle);
	}
	@media (forced-colors: active) {
		::slotted(loam-editor-group:not([data-lead]):not([data-held])) {
			border-inline-start-color: CanvasText;
		}
	}
`;

export class LoamEditorArea extends FASTElement {
	/** The active document's title: the page's `h1`. */
	declare heading: string;
	declare empty: boolean;

	#measure?: ResizeObserver;
	override connectedCallback(): void {
		super.connectedCallback();
		const root = this.getRootNode();
		if (!(root instanceof ShadowRoot)) return;
		const actions = root
			.querySelector('loam-titlebar')
			?.shadowRoot?.querySelector<HTMLElement>('.actions');
		const main = this.parentElement;
		if (!actions || !main) return;
		// Keep the whole active tab reachable. A wide sidebar or a task count can leave too little
		// space, even on desktop. Measure the overlap with the actions in either writing direction.
		const measure = () => {
			const box = main.getBoundingClientRect();
			const end = actions.getBoundingClientRect();
			const overlap = Math.max(0, Math.min(box.right, end.right) - Math.max(box.left, end.left));
			const minimum = Number.parseFloat(
				getComputedStyle(main).getPropertyValue('--violet-shell-size-main-min')
			);
			main.toggleAttribute('data-room-for-tabs', box.width - overlap >= minimum);
			main.style.setProperty('--_actions-width', `${overlap}px`);
		};
		this.#measure = new ResizeObserver(measure);
		// Observe the parts defining the available width. Moving the strip changes main's height.
		for (const part of [
			root.host,
			actions,
			...root.querySelectorAll('loam-sidebar,loam-inspector,loam-rail'),
		]) {
			this.#measure.observe(part, { box: 'border-box' });
		}
		measure();
	}
	override disconnectedCallback(): void {
		this.#measure?.disconnect();
		super.disconnectedCallback();
	}

	constructor() {
		super();
		this.heading = '';
		this.empty = true;
	}
}
observable(LoamEditorArea.prototype, 'heading');
attr({ mode: 'boolean' })(LoamEditorArea.prototype, 'empty');

export const editorAreaDefinition = { name: 'loam-editor-area', template, styles } as const;
