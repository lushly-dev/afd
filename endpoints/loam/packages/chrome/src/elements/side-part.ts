/**
 * @fileoverview `loam-sidebar`, `loam-inspector` and `loam-agents`: `complementary` parts that render inline, as a
 * non-modal overlay drawer, or in the compact class as a modal drawer (`side-drawer.ts`) (5.3). The shell sets
 * `mode`; the part never changes layout state itself, it asks with a `loam-action` event.
 */

import { attr, css, FASTElement, html, ref } from '@lushly-dev/fast-element';
import type { SideMode } from '../layout-class.js';
import { dispatchAction, type ShellPart } from './events.js';
import { registerChromeIcons } from './icons.js';
import type { SideDrawer } from './side-drawer.js';
import { partHeader, partHost, quietButton } from './styles.js';

// The shell names the part here. Its visible heading can instead be the active project's name.
const closeLabel = (part: LoamSidePart) =>
	`Close ${part.dataset.part ?? part.heading.toLowerCase()}`;

const template = html<LoamSidePart>`
	<div class="frame" ${ref('frame')}>
		<div class="header" part="header">
			<h2 class="title">${(x) => x.heading}</h2>
			<button
				class="quiet close"
				type="button"
				aria-label="${closeLabel}"
				title="${closeLabel}"
				@click="${(x) => x.requestClose()}"
			>
				<violet-icon icon="system/close" decorative></violet-icon>
			</button>
		</div>
		<div class="body"><slot></slot></div>
	</div>
	<slot name="handle"></slot>
`;

const styles = (side: ShellPart) => [
	partHost,
	quietButton,
	partHeader,
	css`
		:host {
			position: relative;
			display: block;
			box-sizing: border-box;
			background: var(--violet-color-surface-card);
			color: var(--violet-color-text-primary);
		}
		:host([mode='overlay']) {
			z-index: var(--violet-z-index-overlay);
			background: var(--violet-color-surface-floating);
			box-shadow: var(--violet-shadow-floating);
		}
		:host([mode='drawer']) {
			display: contents;
		}
		/* Until the drawer that is to hold it has loaded. */
		:host([mode='drawer']) > .frame {
			display: none;
		}
		.frame {
			display: flex;
			flex-direction: column;
			block-size: 100%;
			min-block-size: 0;
			overflow: hidden;
		}
		::slotted([slot='handle']) {
			position: absolute;
			inset-block: 0;
		}
		.body {
			flex: 1;
		}
		@media (forced-colors: active) {
			:host {
				background: Canvas;
				color: CanvasText;
			}
			:host([mode='overlay']) {
				border: 1px solid CanvasText;
			}
		}
	`,
	side === 'sidebar'
		? css`
				::slotted([slot='handle']) {
					inset-inline-end: 0;
				}
			`
		: css`
				::slotted([slot='handle']) {
					inset-inline-start: 0;
				}
			`,
];

export class LoamSidePart extends FASTElement {
	declare mode: SideMode;
	declare heading: string;
	declare frame: HTMLElement;
	/** What the drawer gave focus to as it opened, so focus anywhere else is where the person put it. */
	entered?: Element | null;
	/** The compact class's modal drawer, in a chunk of its own that loads when the part first opens as one. */
	#drawer: SideDrawer | undefined;

	constructor() {
		super();
		registerChromeIcons();
		this.mode = 'inline';
		this.heading = '';
	}

	get shellPart(): ShellPart {
		return this.localName.slice(5) as ShellPart;
	}

	override connectedCallback(): void {
		super.connectedCallback();
		this.setAttribute('role', 'complementary');
		this.setAttribute('aria-label', this.heading);
		this.#sync();
	}

	override disconnectedCallback(): void {
		this.#drawer?.dialog.close();
		super.disconnectedCallback();
	}

	modeChanged(): void {
		// The shell sets `mode` and `hidden` in one update; open the drawer once both are in, since a
		// dialog inside a hidden part cannot take focus. Opening waits for the drawer's chunk, so when
		// one drawer replaces another, the old one has closed and returned focus.
		queueMicrotask(() => this.#sync());
	}

	headingChanged(): void {
		if (!this.$fastController?.isConnected) return;
		this.setAttribute('aria-label', this.heading);
		this.#drawer?.dialog.setAttribute('aria-label', this.heading);
	}

	requestClose(): void {
		dispatchAction(this, { action: 'close', part: this.shellPart });
	}

	/** Move the frame into the drawer and open it modally, or back into the part and close it. */
	#sync(): void {
		if (this.mode !== 'drawer') this.#drawer?.close();
		else if (this.#shows())
			void import('./side-drawer.js')
				.then(({ SideDrawer }) => {
					if (!this.#shows()) return;
					this.#drawer ??= new SideDrawer(this);
					this.#drawer.open();
				})
				.catch((cause) => {
					// No drawer came, so the part is closed again rather than open and nowhere.
					if (this.#shows()) this.requestClose();
					reportError(cause);
				});
	}

	#shows(): boolean {
		return this.$fastController?.isConnected && this.mode === 'drawer' && !this.hidden;
	}
}
attr(LoamSidePart.prototype, 'mode');
attr(LoamSidePart.prototype, 'heading');

export class LoamSidebar extends LoamSidePart {}
export class LoamInspector extends LoamSidePart {}
/** The agents' pane (#5767): the shell's own, so no app declares, closes or fills it. */
export class LoamAgents extends LoamSidePart {}

export const sidebarDefinition = {
	name: 'loam-sidebar',
	template,
	styles: styles('sidebar'),
} as const;
export const inspectorDefinition = {
	name: 'loam-inspector',
	template,
	styles: styles('inspector'),
} as const;
export const agentsDefinition = {
	name: 'loam-agents',
	template,
	styles: [
		...styles('agents'),
		// An agent's side fills the pane, and what is in it scrolls: the message box stays in view.
		css`
			.body {
				display: flex;
				flex-direction: column;
				padding: 0;
			}
			/* What the tabs leave, however long its conversation is: 100% of the pane cut the message box off below. */
			::slotted(loam-copilot-panel) {
				flex: 1 0 var(--violet-shell-size-panel-min);
				block-size: auto;
				min-block-size: 0;
			}
		`,
	],
} as const;
