/**
 * @fileoverview `loam-titlebar`: `banner`, "Loam". The title, the New button (documents specification, 7),
 * the palette's search button, the inbox's button (phase 4 specification, 10.3), the part toggles and the account
 * button (5.1, 6.5). The New button is text with no icon, and its menu is the `new` chunk's, loaded on its first
 * press. The inbox's is text too, "Inbox 3" with the unread count, its name "Inbox 3 unread" (15): 10.3's bell,
 * which Violet's system icons do not draw.
 */

import {
	attr,
	css,
	FASTElement,
	html,
	nullableNumberConverter,
	when,
} from '@lushly-dev/fast-element';
import { dispatchAction } from './events.js';
import { registerChromeIcons } from './icons.js';
import { partHost, quietButton } from './styles.js';

const toggle = (part: 'sidebar' | 'inspector' | 'panel', label: string) => html<LoamTitlebar>`
	<button
		class="quiet toggle"
		type="button"
		data-toggle="${() => part}"
		aria-pressed="${(x) => String(x.shown(part))}"
		@keydown="${(_, c) => {
			const button = c.event.currentTarget as HTMLButtonElement;
			if (
				(c.event as KeyboardEvent).key !== 'Escape' ||
				button.ariaDisabled !== 'true' ||
				button.hasAttribute('data-dismissed')
			)
				return true;
			button.setAttribute('data-dismissed', '');
			c.event.stopPropagation();
			return false;
		}}"
		@blur="${(_, c) => (c.event.currentTarget as HTMLElement).removeAttribute('data-dismissed')}"
		@click="${(x, c) => {
			const button = c.event.currentTarget as HTMLButtonElement;
			if (button.ariaDisabled === 'true') {
				button.removeAttribute('data-dismissed');
				button.focus();
			} else dispatchAction(x, { action: 'toggle', part });
		}}"
	>
		${() => label}
	</button>
	<span class="reason" id="${() => `reason-${part}`}"></span>
`;

// The search button's label carries the shortcut it shows, so its name contains its visible text
// (WCAG 2.5.3). It needs the label: at compact width only the icon shows.
/** The name, with a non-default persona's title beside it (phase 3 specification, 6.3). */
const named = (x: LoamTitlebar): string => (x.persona ? `${x.account} · ${x.persona}` : x.account);

/** The count the inbox's button shows and names alike (WCAG 2.5.3): `99+` past 99. */
const countOf = (unread: number): string => (unread > 99 ? '99+' : String(unread));

const template = html<LoamTitlebar>`
	<span class="name">Loam</span>
	<span class="new"
		><button
			class="quiet"
			type="button"
			aria-haspopup="menu"
			aria-expanded="false"
			@click="${(x) => dispatchAction(x, { action: 'new' })}"
			@keydown="${(x, c) => {
				const { key } = c.event as KeyboardEvent;
				return !/^Arrow(Down|Up)$/.test(key) || dispatchAction(x, { action: 'new', key });
			}}"
		>
			New
		</button></span
	>
	<button
		class="quiet search"
		type="button"
		aria-label="${(x) => `Search commands ${x.shortcut}`}"
		aria-keyshortcuts="${(x) => x.ariaShortcut}"
		@click="${(x) => dispatchAction(x, { action: 'palette-open' })}"
	>
		<violet-icon icon="system/search" decorative></violet-icon>
		<span>Search commands</span>
		<kbd>${(x) => x.shortcut}</kbd>
	</button>
	<span class="spacer"></span>
	${when(
		(x) => x.runningTasks > 0 || x.tasksOpen,
		html<LoamTitlebar>`
			<button
				class="quiet tasks"
				type="button"
				aria-expanded="${(x) => String(x.tasksOpen)}"
				aria-label="${(x) =>
					x.runningTasks > 0 ? `Tasks ${countOf(x.runningTasks)} running` : 'Background tasks'}"
				@click="${(x) => dispatchAction(x, { action: 'task-panel' })}"
			>
				Tasks <span class="count" ?hidden="${(x) => !(x.runningTasks > 0)}"
					>${(x) => countOf(x.runningTasks)}</span
				>
			</button>
		`
	)}
	<button
		class="quiet inbox"
		type="button"
		aria-label="${(x) => (x.unread > 0 ? `Inbox ${countOf(x.unread)} unread` : 'Inbox')}"
		@click="${(x) => dispatchAction(x, { action: 'inbox' })}"
	>
		Inbox <span class="count" ?hidden="${(x) => !(x.unread > 0)}"
			>${(x) => countOf(x.unread)}</span
		>
	</button>
	<span class="toggles" role="group" aria-label="Parts">
		${toggle('sidebar', 'Sidebar')} ${toggle('panel', 'Panel')} ${toggle('inspector', 'Inspector')}
	</span>
	${when(
		(x) => x.account === '',
		html<LoamTitlebar>`
			<button
				class="quiet account"
				type="button"
				@click="${(x) => dispatchAction(x, { action: 'sign-in' })}"
			>
				Sign in
			</button>
		`
	)}
	${when(
		(x) => x.account !== '' && x.provider,
		html<LoamTitlebar>`<button class="quiet account" type="button" aria-haspopup="menu" aria-expanded="false" @click="${(
			x
		) => dispatchAction(x, { action: 'account-menu' })}">${named}</button>`
	)}
	${when(
		(x) => x.account !== '' && !x.provider,
		html<LoamTitlebar>`
			<span class="actor">${named}</span>
			<button
				class="quiet account"
				type="button"
				@click="${(x) => dispatchAction(x, { action: 'sign-out' })}"
			>
				Sign out
			</button>
		`
	)}
`;

const styles = [
	partHost,
	quietButton,
	css`
		:host {
			display: flex;
			align-items: center;
			gap: var(--violet-space-inline-tight);
			block-size: var(--violet-shell-size-titlebar);
			padding-inline: var(--violet-space-inline-group);
			background: var(--violet-color-surface-subtle);
			color: var(--violet-color-text-secondary);
			border-block-end: 1px solid var(--violet-color-border-subtle);
			overflow: hidden;
			container-type: inline-size;
		}
		.name {
			padding-inline-end: var(--violet-space-inline-group);
			color: var(--violet-color-text-primary);
			font-size: var(--violet-type-label-size);
			line-height: var(--violet-type-label-line);
			font-weight: var(--violet-weight-semibold);
		}
		.spacer {
			flex: 1;
		}
		.new {
			position: relative;
		}
		.count {
			color: var(--violet-color-text-primary);
			font-weight: var(--violet-weight-semibold);
		}
		.toggles {
			display: inline-flex;
			gap: var(--violet-space-inline-tight);
		}
		.reason {
			display: none;
			position: fixed;
			inset-block-start: var(--violet-shell-size-titlebar);
			inset-inline-end: calc(var(--violet-size-target-comfortable) + var(--violet-space-inline-group));
			z-index: calc(var(--violet-z-index-popover) + 1);
			background: var(--violet-color-surface-floating);
			color: var(--violet-color-text-primary);
			border-radius: var(--violet-radius-control);
			box-shadow: var(--violet-shadow-floating);
			padding: var(--violet-space-stack-tight) var(--violet-space-inline-group);
			font-size: var(--violet-type-label-size);
			line-height: var(--violet-type-label-line);
			font-weight: var(--violet-type-label-weight);
		}
		.toggle[aria-describedby]:focus:not([data-dismissed]) + .reason {
			display: block;
		}
		.actor {
			font-size: var(--violet-type-label-size);
			line-height: var(--violet-type-label-line);
			color: var(--violet-color-text-secondary);
			overflow: hidden;
			text-overflow: ellipsis;
			white-space: nowrap;
		}
		kbd {
			font: inherit;
			font-size: var(--violet-type-caption-size);
			line-height: var(--violet-type-caption-line);
			color: var(--violet-color-text-secondary);
		}
		@container (max-width: 560px) {
			.search span,
			.search kbd,
			.actor {
				display: none;
			}
		}
		@media (forced-colors: active) {
			.reason {
				border: 1px solid CanvasText;
				background: Canvas;
				color: CanvasText;
			}
			:host {
				background: Canvas;
				color: CanvasText;
				border-block-end-color: CanvasText;
			}
			.name,
			.actor,
			kbd,
			.count {
				color: CanvasText;
			}
			.quiet:hover kbd,
			.quiet:active kbd,
			.quiet:hover .count,
			.quiet:active .count {
				color: inherit;
			}
		}
	`,
];

export class LoamTitlebar extends FASTElement {
	/** The signed-in name, or empty when signed out. */
	declare account: string;
	/** The active persona's title, shown beside the name; empty for `default` (phase 3 specification, 6.3). */
	declare persona: string;
	/** The palette chord as the platform writes it, for example `⌘K` or `Ctrl+K`. */
	declare shortcut: string;
	/** The palette chord for `aria-keyshortcuts`, for example `Meta+K`. */
	declare ariaShortcut: string;
	/** The parts shown now, space-separated: `sidebar`, `inspector`, `panel`. */
	declare shownParts: string;
	/** A `provider` deployment: the account button opens the account menu (phase 3 specification, 5.1). */
	declare provider: boolean;
	/** The person's unread notices, which the inbox's button shows and names (phase 4 specification, 10.3, 15). */
	declare unread: number;
	/** The person's running background tasks, shown as a top-bar count (Mail step F8e, §9.1). */
	declare runningTasks: number;
	/** Whether the background tasks panel is open, for `aria-expanded` on the indicator button. */
	declare tasksOpen: boolean;

	constructor() {
		super();
		registerChromeIcons();
		this.account = '';
		this.persona = '';
		this.shortcut = 'Ctrl+K';
		this.ariaShortcut = 'Control+K';
		this.shownParts = '';
		this.unread = 0;
		this.runningTasks = 0;
		this.tasksOpen = false;
	}

	override connectedCallback(): void {
		super.connectedCallback();
		this.setAttribute('role', 'banner');
		this.setAttribute('aria-label', 'Loam');
	}

	/** Sections clear only their own explanation when an app or another section takes over. */
	setToggleReason(
		part: 'sidebar' | 'inspector' | 'panel',
		reason: string,
		previous?: string
	): void {
		const button = this.shadowRoot?.querySelector(`[data-toggle="${part}"]`);
		const note = this.shadowRoot?.getElementById(`reason-${part}`);
		if (!button || !note || (previous && note.textContent !== previous)) return;
		if (note.textContent !== reason) button.removeAttribute('data-dismissed');
		note.textContent = reason;
		if (reason) {
			button.setAttribute('aria-disabled', 'true');
			button.setAttribute('title', reason);
			button.setAttribute('aria-describedby', note.id);
		} else {
			button.removeAttribute('aria-disabled');
			button.removeAttribute('title');
			button.removeAttribute('aria-describedby');
		}
	}

	/** Move focus to a part's toggle, for when the part that held focus closes. */
	focusToggle(part: 'sidebar' | 'inspector' | 'panel'): void {
		this.shadowRoot?.querySelector<HTMLElement>(`[data-toggle="${part}"]`)?.focus();
	}

	/** Move focus to the background tasks indicator when visible. */
	focusTasks(): boolean {
		const button = this.shadowRoot?.querySelector<HTMLElement>('button.tasks');
		if (!button || button.hidden) return false;
		button.focus();
		return true;
	}

	shown(part: string): boolean {
		return this.shownParts.split(' ').includes(part);
	}
}
attr(LoamTitlebar.prototype, 'account');
attr(LoamTitlebar.prototype, 'persona');
attr(LoamTitlebar.prototype, 'shortcut');
attr({ attribute: 'key-shortcut' })(LoamTitlebar.prototype, 'ariaShortcut');
attr({ attribute: 'shown-parts' })(LoamTitlebar.prototype, 'shownParts');
attr({ mode: 'boolean' })(LoamTitlebar.prototype, 'provider');
attr({ converter: nullableNumberConverter })(LoamTitlebar.prototype, 'unread');
attr({ attribute: 'running-tasks', converter: nullableNumberConverter })(
	LoamTitlebar.prototype,
	'runningTasks'
);
attr({ attribute: 'task-panel-open', mode: 'boolean' })(LoamTitlebar.prototype, 'tasksOpen');

export const titlebarDefinition = { name: 'loam-titlebar', template, styles } as const;
