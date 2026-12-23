/**
 * @fileoverview `loam-rail` and `loam-tabbar`: `navigation`, "Apps", with two bands and a divider (phase 2
 * specification, 7.1 and 7.2). The top band, "Project apps", holds Projects, the project switcher,
 * Documents, then the apps that belong under a project; the bottom band, "Workspace apps", the apps with
 * no project now. New app follows the apps. Account and Settings stay pinned outside the scrolling list. `RailBands` (`../rail/rail-bands.ts`) owns the app entries; no slot takes them. The bands
 * scroll, and one `loam-tooltip` in this shadow root serves every entry, in the top layer, so no list
 * clips it (7.5, #709). Its chunk loads on the first hover, focus or press here, which it is then given.
 */

import { attr, css, FASTElement, html, observable } from '@lushly-dev/fast-element';
import { dispatchAction } from './events.js';
import { registerChromeIcons } from './icons.js';
import { partHost, quietButton } from './styles.js';

const accountLabel = (x: LoamAppNav): string =>
	x.account ? `Account: ${x.account}${x.persona ? ` · ${x.persona}` : ''}` : 'Account, signed out';

const template = html<LoamAppNav>`
	<div class="stack">
		<div class="bands">
			<ul class="band top" aria-label="Project apps">
				<loam-section-entry
					section="projects"
					label="Projects"
					icon="system/grid"
					variant="${(x) => x.variant}"
				></loam-section-entry>
				<loam-project-switcher variant="${(x) => (x.withHeader ? 'header' : x.variant)}"></loam-project-switcher>
				<loam-section-entry
					section="documents"
					label="Documents"
					icon="system/document"
					variant="${(x) => x.variant}"
				></loam-section-entry>
			</ul>
			<hr class="divider" aria-hidden="true" />
			<ul class="band bottom" aria-label="Workspace apps"></ul>
		</div>
		<button type="button" class="quiet new" aria-label="New app" :tip="${() => 'New app'}"
			@click="${(x) => dispatchAction(x, { action: 'new-app' })}">
			<violet-icon icon="system/plus" decorative></violet-icon>
		</button>
	</div>
	<ul class="end" aria-label="Account and settings">
		<li>
			<button class="quiet account" type="button" aria-label="${accountLabel}" :tip="${accountLabel}"
				aria-haspopup="menu" aria-expanded="false"
				@click="${(x) => dispatchAction(x, { action: 'account-menu' })}"
				@keydown="${(x, c) => {
					const { key } = c.event as KeyboardEvent;
					return (
						!/^Arrow(Down|Up)$/.test(key) || dispatchAction(x, { action: 'account-menu', key })
					);
				}}">
				<span class="persona" aria-hidden="true" data-initials="${(x) => x.initials}"><violet-icon icon="system/person" decorative></violet-icon></span>
			</button>
		</li>
		<loam-section-entry
			class="settings"
			section="settings"
			label="Settings"
			icon="system/settings"
			variant="${(x) => x.variant}"
		></loam-section-entry>
	</ul>
`;

const navStyles = css`
	.stack,
	.bands,
	.band,
	.end,
	.end li {
		display: flex;
		align-items: center;
		margin: 0;
		padding: 0;
		list-style: none;
		gap: var(--violet-space-inline-tight);
	}
	.stack,
	.bands {
		min-block-size: 0;
		min-inline-size: 0;
		scrollbar-width: thin;
	}
	.quiet {
		flex: none;
		inline-size: var(--violet-size-target-comfortable);
		block-size: var(--violet-size-target-comfortable);
		padding: 0;
	}
	.quiet violet-icon {
		--violet-icon-size: var(--violet-type-body-line);
	}
	.persona {
		display: flex;
		align-items: center;
		justify-content: center;
		overflow: hidden;
		inline-size: var(--violet-size-target-compact);
		block-size: var(--violet-size-target-compact);
		border: 1px solid var(--violet-color-border-subtle);
		border-radius: var(--violet-radius-round);
		background: var(--violet-color-surface-card);
		font-size: var(--violet-type-caption-size);
		font-weight: var(--violet-weight-semibold);
	}
	.persona::before {
		content: attr(data-initials);
	}
	.account[aria-expanded='true'] .persona {
		background: var(--violet-color-control-selected-background);
		color: var(--violet-color-control-selected-foreground);
		border-color: currentColor;
	}
	.divider {
		flex: none;
		margin: 0;
		border: 0;
		background: var(--violet-color-border-subtle);
	}
	.bottom:empty,
	.divider:has(+ .bottom:empty),
	[data-initials] violet-icon {
		display: none;
	}
	@media (forced-colors: active) {
		.persona {
			background: transparent;
			border-color: currentColor;
		}
		.divider {
			background: CanvasText;
		}
	}
`;

export abstract class LoamAppNav extends FASTElement {
	abstract readonly variant: 'rail' | 'tabbar';
	declare withHeader: boolean;
	declare account: string;
	declare persona: string | undefined;
	/** The monogram, drawn by `.persona::before`: as text in the button it would be a label its name lacks (WCAG 2.5.3, #5591). */
	declare initials: string | null;

	accountChanged(): void {
		this.initials = null;
		if (this.account)
			void import('../identity/avatar.js').then((avatar) => {
				if (this.account) this.initials = avatar.avatarInitials(this.account);
			});
	}

	constructor() {
		super();
		registerChromeIcons();
		this.account = '';
	}

	#tooltip: Promise<{ handle(type: string, path: EventTarget[], replayed: boolean): void }> | null =
		null;

	override connectedCallback(): void {
		super.connectedCallback();
		this.setAttribute('role', 'navigation');
		this.setAttribute('aria-label', 'Apps');
		this.#wakeOn('addEventListener');
	}

	#wakeOn(method: 'addEventListener' | 'removeEventListener'): void {
		for (const type of ['pointerover', 'focusin', 'click'])
			this.shadowRoot?.[method](type, this.#wake);
	}

	/**
	 * The first event that needs the tooltip loads it, and is handed to it if it still holds: the pointer
	 * still over its target, focus still on it (phase 2 specification, 7.5). A failed load is tried again.
	 */
	#wake = (event: Event): void => {
		const path = event.composedPath();
		const { type } = event;
		this.#tooltip ??= import('./tooltip.js')
			.then(({ attachTooltip }) => attachTooltip(this))
			.then((tip) => {
				this.#wakeOn('removeEventListener');
				return tip;
			})
			.catch((cause: unknown) => {
				this.#tooltip = null;
				throw cause;
			});
		void this.#tooltip.then((tip) => tip.handle(type, path, true)).catch(reportError);
	};

	/** A band's list, which `RailBands` fills. */
	band(band: 'top' | 'bottom'): HTMLUListElement {
		return this.shadowRoot?.querySelector(`.${band}`) as HTMLUListElement;
	}
}

observable(LoamAppNav.prototype, 'initials');
attr({ attribute: 'with-project-header', mode: 'boolean' })(LoamAppNav.prototype, 'withHeader');
attr(LoamAppNav.prototype, 'account');
attr(LoamAppNav.prototype, 'persona');

export class LoamRail extends LoamAppNav {
	readonly variant = 'rail';
}
export class LoamTabbar extends LoamAppNav {
	readonly variant = 'tabbar';
}

export const railDefinition = {
	name: 'loam-rail',
	template,
	styles: [
		partHost,
		quietButton,
		navStyles,
		css`
			:host {
				display: flex;
				flex-direction: column;
				align-items: center;
				gap: var(--violet-space-inline-tight);
				inline-size: var(--violet-shell-size-rail);
				padding-block: var(--violet-space-stack-group);
				position: relative;
				padding-block-start: calc(var(--violet-space-stack-group) + var(--violet-size-target-comfortable) + var(--violet-space-inline-tight));
				background: var(--violet-color-surface-subtle);
			}
			.stack,
			.bands,
			.band,
			.end {
				flex-direction: column;
			}
			:host([with-project-header]) loam-project-switcher {
				position: absolute;
				inset-inline-start: var(--violet-shell-size-rail);
				inset-block-end: 100%;
				inline-size: min(var(--_sidebar-width), calc(100vw - var(--violet-shell-size-rail) - var(--_actions-width, 0px)));
				background: var(--violet-color-surface-card);
				block-size: var(--violet-shell-size-titlebar);
			}
			.stack {
				overflow: auto;
				align-self: stretch;
			}
			.bands {
				flex: none;
			}
			.end {
				margin-block-start: auto;
			}
			.divider {
				margin-block: var(--violet-space-stack-tight);
				inline-size: var(--violet-size-target-compact);
				block-size: 1px;
			}
			@media (forced-colors: active) {
				:host {
					background: Canvas;
					border-inline-end: 1px solid CanvasText;
				}
			}
		`,
	],
} as const;

export const tabbarDefinition = {
	name: 'loam-tabbar',
	template,
	styles: [
		partHost,
		quietButton,
		navStyles,
		css`
			:host {
				display: flex;
				align-items: center;
				justify-content: safe center;
				gap: var(--violet-space-inline-tight);
				block-size: var(--violet-shell-size-tabbar);
				padding-inline: var(--violet-space-inline-group);
				background: var(--violet-color-surface-subtle);
				border-block-start: 1px solid var(--violet-color-border-subtle);
			}
			.stack {
				display: contents;
			}
			.bands {
				overflow: auto;
			}
			.divider {
				inline-size: 1px;
				block-size: var(--violet-size-target-compact);
			}
			@media (forced-colors: active) {
				:host {
					background: Canvas;
					border-block-start-color: CanvasText;
				}
			}
		`,
	],
} as const;
