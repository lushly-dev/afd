/**
 * @fileoverview `loam-titlebar`: `banner`, "Loam". The mark, the palette's search button,
 * the inbox button, the part toggles and the running task count. New app and Account live in app navigation.
 * A toggle's tooltip shows its name or the reason the current view has disabled it.
 */

import {
	attr,
	css,
	FASTElement,
	html,
	nullableNumberConverter,
	when,
} from '@lushly-dev/fast-element';
import { dispatchAction, type ShellPart } from './events.js';
import { registerChromeIcons } from './icons.js';
import { partHost, quietButton } from './styles.js';

const toggle = (part: ShellPart, label: string, icon: string) => html<LoamTitlebar>`
	<button
		title="${() => label}"
		class="quiet toggle"
		aria-label="${() => label}"
		type="button"
		data-toggle="${() => part}"
		aria-pressed="${(x) => String(x.shown(part))}"
		@click="${(x, c) => {
			const button = c.event.currentTarget as HTMLButtonElement;
			if (button.ariaDisabled === 'true') {
				button.removeAttribute('data-dismissed');
				button.focus();
			} else dispatchAction(x, { action: 'toggle', part });
		}}"
	>
		<violet-icon icon="${() => `system/${icon}`}" decorative></violet-icon>
	</button>
	<span class="reason" hidden id="${() => `reason-${part}`}"></span>
`;

// The tooltip and accessible name both teach the shortcut.
const searchLabel = (x: LoamTitlebar) => `Search commands ${x.shortcut}`;

/** The count the inbox's button shows and names alike (WCAG 2.5.3): `99+` past 99. */
const countOf = (unread: number): string => (unread > 99 ? '99+' : String(unread));

const template = html<LoamTitlebar>`
	<violet-icon class="mark" icon="brand/loam" decorative></violet-icon>
	<button
		class="quiet search"
		title="${searchLabel}"
		type="button"
		aria-label="${searchLabel}"
		aria-keyshortcuts="${(x) => x.ariaShortcut}"
		@click="${(x) => dispatchAction(x, { action: 'palette-open' })}"
	>
		<violet-icon icon="system/search" decorative></violet-icon>
	</button>
	<div class="actions">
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
			title="Inbox"
			type="button"
			aria-label="${(x) => (x.unread > 0 ? `Inbox ${countOf(x.unread)} unread` : 'Inbox')}"
			@click="${(x) => dispatchAction(x, { action: 'inbox' })}"
		>
			<violet-icon icon="system/inbox" decorative></violet-icon><span class="caption">Inbox</span> <span class="count" ?hidden="${(x) => !(x.unread > 0)}"
				>${(x) => countOf(x.unread)}</span
			>
		</button>
		<span class="toggles" role="group" aria-label="Parts">
			${toggle('sidebar', 'Sidebar', 'panel-left')} ${toggle('panel', 'Panel', 'panel-bottom')} ${toggle('inspector', 'Inspector', 'panel-right')} ${toggle('agents', 'Agents', 'chat')}
		</span>
	</div>
`;

const styles = [
	partHost,
	quietButton,
	css`
		:host {
			position: relative;
			display: flex;
			align-items: center;
			block-size: var(--violet-shell-size-titlebar);
			background: transparent;
			color: var(--violet-color-text-secondary);
			pointer-events: none;
		}
		.mark {
			--violet-icon-size: var(--violet-type-heading-section-line);
			flex: none;
			margin-inline: calc((var(--violet-shell-size-rail) - var(--violet-type-heading-section-line)) / 2);
			color: var(--violet-color-text-primary);
		}
		.actions, .toggles {
			display: flex;
			align-items: center;
			pointer-events: auto;
		}
		.actions {
			margin-inline-start: auto;
			padding-inline: var(--violet-space-inline-tight);
			gap: var(--violet-space-inline-tight);
			block-size: 100%;
			background: var(--violet-color-surface-subtle);
		}
		.quiet { padding-inline: 0; }
		.mark, .search {
			pointer-events: auto;
		}
		@media (min-width: 640px) {
			.search {
				position: absolute;
				inset-block-start: calc(100% + var(--violet-space-stack-group));
				inset-inline-start: calc((var(--violet-shell-size-rail) - var(--violet-size-target-comfortable)) / 2);
				inline-size: var(--violet-size-target-comfortable);
				block-size: var(--violet-size-target-comfortable);
			}
		}
		.count {
			font: inherit;
			font-size: var(--violet-type-caption-size);
			padding-inline: var(--violet-space-inline-tight);
			background: var(--violet-color-control-selected-background);
			color: var(--violet-color-control-selected-foreground);
			border-radius: var(--violet-radius-inset);
		}
		.toggles {
			padding-inline-start: var(--violet-space-inline-tight);
		}
		@media (max-width: 639.98px) {
			.caption { display: none; }
			.actions { gap: 0; padding: 0; }
			.toggles { padding: 0; }
			.tasks, .inbox {
				flex-direction: column;
				gap: 0;
				line-height: var(--violet-type-caption-line);
			}
		}
		@media (forced-colors: active) {
			:host {
				color: CanvasText;
			}
			.mark {
				color: CanvasText;
			}
			.count {
				background: inherit;
				color: inherit;
			}
		}
	`,
];

export class LoamTitlebar extends FASTElement {
	/** The palette chord as the platform writes it, for example `⌘K` or `Ctrl+K`. */
	declare shortcut: string;
	/** The palette chord for `aria-keyshortcuts`, for example `Meta+K`. */
	declare ariaShortcut: string;
	/** The parts shown now, space-separated: `sidebar`, `inspector`, `panel`, `agents`. */
	declare shownParts: string;
	/** The person's unread notices, which the inbox's button shows and names (phase 4 specification, 10.3, 15). */
	declare unread: number;
	/** The person's running background tasks, shown as a top-bar count (Mail step F8e, §9.1). */
	declare runningTasks: number;
	/** Whether the background tasks panel is open, for `aria-expanded` on the indicator button. */
	declare tasksOpen: boolean;

	constructor() {
		super();
		registerChromeIcons();
		this.shortcut = 'Ctrl+K';
		this.ariaShortcut = 'Control+K';
		this.shownParts = '';
		this.unread = 0;
		this.runningTasks = 0;
		this.tasksOpen = false;
	}

	#measure?: ResizeObserver;

	override connectedCallback(): void {
		super.connectedCallback();
		this.setAttribute('role', 'banner');
		this.setAttribute('aria-label', 'Loam');
		// A persisted wide sidebar can extend under the counters at medium widths.
		const root = this.getRootNode();
		const actions = this.shadowRoot?.querySelector<HTMLElement>('.actions');
		if (root instanceof ShadowRoot && actions) {
			this.#measure = new ResizeObserver(() =>
				(root.host as HTMLElement).style.setProperty('--_actions-width', `${actions.offsetWidth}px`)
			);
			this.#measure.observe(actions, { box: 'border-box' });
		}
	}

	override disconnectedCallback(): void {
		this.#measure?.disconnect();
		super.disconnectedCallback();
	}

	/** Sections clear only their own explanation when an app or another section takes over. */
	setToggleReason(
		part: 'sidebar' | 'inspector' | 'panel',
		reason: string,
		previous?: string
	): void {
		const button = this.shadowRoot?.querySelector<HTMLButtonElement>(`[data-toggle="${part}"]`);
		const note = button?.nextElementSibling;
		if (
			!button ||
			!note ||
			note.textContent === reason ||
			(previous && note.textContent !== previous)
		)
			return;
		button.removeAttribute('data-dismissed');
		note.textContent = reason;
		button.title = reason || button.ariaLabel || '';
		button.ariaDisabled = reason ? 'true' : null;
		if (reason) {
			button.setAttribute('aria-describedby', note.id);
			// Title and description are available immediately. Only the visual hint needs this chunk.
			void import('./toggle-reason.js').then((m) => m.explain(this)).catch(reportError);
		} else button.removeAttribute('aria-describedby');
	}

	/** Move focus to a part's toggle, for when the part that held focus closes. */
	focusToggle(part: ShellPart): void {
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
attr(LoamTitlebar.prototype, 'shortcut');
attr({ attribute: 'key-shortcut' })(LoamTitlebar.prototype, 'ariaShortcut');
attr({ attribute: 'shown-parts' })(LoamTitlebar.prototype, 'shownParts');
attr({ converter: nullableNumberConverter })(LoamTitlebar.prototype, 'unread');
attr({ attribute: 'running-tasks', converter: nullableNumberConverter })(
	LoamTitlebar.prototype,
	'runningTasks'
);
attr({ attribute: 'task-panel-open', mode: 'boolean' })(LoamTitlebar.prototype, 'tasksOpen');

export const titlebarDefinition = { name: 'loam-titlebar', template, styles } as const;
