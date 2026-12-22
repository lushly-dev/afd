/**
 * @fileoverview The rail and compact tab bar's account menu, lazy on the persona button.
 * Signed out, only Sign in. Local sessions have a name and Sign out. Provider sessions add
 * the account section and persona switch. Keep these behind the same APG menu button.
 */

import { css, FASTElement, html } from '@lushly-dev/fast-element';
import { dispatchAction } from '../elements/events.js';
import type { LoamShell } from '../elements/shell.js';

const template = html<LoamAccountMenu>`
	<div class="menu" role="menu" aria-label="Account" @keydown="${(x, c) =>
		x.keydown(c.event as KeyboardEvent)}">
		<div class="who" role="none"></div>
		<div class="personas" role="group" aria-label="Persona"></div>
	</div>
`;

const styles = css`
	:host {
		position: fixed;
		inset-block-end: calc(var(--violet-shell-size-statusbar) + var(--violet-size-target-comfortable) + var(--violet-space-stack-group));
		inset-inline-start: var(--violet-shell-size-rail);
		max-inline-size: min(var(--violet-shell-size-sidebar-default), 90vw);
		overflow-wrap: anywhere;
		z-index: 10;
	}
	:host([compact]) {
		inset-block-end: var(--violet-shell-size-tabbar);
		inset-inline: auto var(--violet-space-inline-group);
	}
	.menu {
		display: grid;
		min-inline-size: min(var(--violet-shell-size-sidebar-min), 80vw);
		max-block-size: 65dvh;
		overflow: auto;
		padding: var(--violet-space-inline-hairline);
		border: 1px solid var(--violet-color-border-subtle);
		border-radius: var(--violet-radius-floating);
		background: var(--violet-color-surface-floating);
		box-shadow: var(--violet-shadow-floating);
		color: var(--violet-color-text-primary);
	}
	.who {
		display: grid;
		margin: 0;
		padding: var(--violet-space-inline-tight) var(--violet-space-inline-group);
		border-block-end: 1px solid var(--violet-color-border-subtle);
	}
	.name {
		font-size: var(--violet-type-label-size);
		line-height: var(--violet-type-label-line);
		font-weight: var(--violet-weight-semibold);
	}
	.workspace, .email {
		color: var(--violet-color-text-secondary);
		font-size: var(--violet-type-caption-size);
		line-height: var(--violet-type-caption-line);
	}
	.item {
		min-block-size: var(--violet-size-target-natural);
		padding-inline: var(--violet-space-inline-group);
		border: 0;
		border-radius: var(--violet-radius-control);
		background: transparent;
		color: var(--violet-color-text-primary);
		font: inherit;
		font-size: var(--violet-type-label-size);
		text-align: start;
		cursor: pointer;
		transition:
			background-color var(--violet-duration-fast) var(--violet-easing-standard),
			color var(--violet-duration-fast) var(--violet-easing-standard);
	}
	.personas {
		display: grid;
		border-block-end: 1px solid var(--violet-color-border-subtle);
	}
	.who:empty, .personas:empty {
		display: none;
	}
	.item[aria-checked='true'] {
		background: var(--violet-color-control-selected-background);
		color: var(--violet-color-control-selected-foreground);
		font-weight: var(--violet-weight-semibold);
	}
	.item:hover {
		background: var(--violet-color-action-secondary-hover);
	}
	.item:active {
		background: var(--violet-color-action-secondary-pressed);
	}
	.item:focus-visible {
		outline: var(--violet-shell-size-focus) solid var(--violet-color-focus-ring);
		outline-offset: calc(-1 * var(--violet-shell-size-focus));
	}
	@media (prefers-reduced-motion: reduce) {
		.item {
			transition: none;
		}
	}
	@media (forced-colors: active) {
		.menu {
			border-color: CanvasText;
		}
		.item:focus-visible {
			outline-color: Highlight;
		}
		.item[aria-checked='true'] {
			background: Highlight;
			color: HighlightText;
		}
	}
`;

interface Personas {
	personas: { id: string; title: string }[];
	active: string;
}

export class LoamAccountMenu extends FASTElement {
	button!: HTMLButtonElement;
	#off?: () => void;
	#watch = new MutationObserver(() => this.close(false));
	// Focus changes inside one shadow root do not reach the document.
	#leaveTrigger = () => {
		if (!this.#items().length) this.close(false);
	};
	#outside = (event: Event) => {
		const path = event.composedPath();
		if (!path.includes(this) && !path.includes(this.button)) this.close(false);
	};

	override disconnectedCallback(): void {
		this.#off?.();
		this.#watch.disconnect();
		this.ownerDocument.removeEventListener('pointerdown', this.#outside, true);
		this.ownerDocument.removeEventListener('focusin', this.#outside, true);
		this.button.removeEventListener('blur', this.#leaveTrigger);
		this.button.ariaExpanded = 'false';
		super.disconnectedCallback();
	}

	get menu(): HTMLElement {
		return this.shadowRoot?.querySelector('.menu') as HTMLElement;
	}

	#items(): HTMLElement[] {
		return [...this.menu.querySelectorAll<HTMLElement>('button')];
	}

	#item(title: string, choose: () => void, parent = this.menu): HTMLButtonElement {
		const item = this.ownerDocument.createElement('button');
		item.className = 'item';
		item.type = 'button';
		item.tabIndex = -1;
		item.role = 'menuitem';
		item.textContent = title;
		item.addEventListener('click', () => {
			this.close();
			choose();
		});
		parent.append(item);
		return item;
	}

	async open(shell: LoamShell, nav: Element, key?: string): Promise<void> {
		this.button.ariaExpanded = 'true';
		this.#watch.observe(nav, {
			attributes: true,
			attributeFilter: ['hidden', 'account', 'persona'],
		});
		this.ownerDocument.addEventListener('pointerdown', this.#outside, true);
		this.ownerDocument.addEventListener('focusin', this.#outside, true);
		this.button.addEventListener('blur', this.#leaveTrigger);
		const kernel = shell.kernel;
		this.#off = kernel?.subscribe((event) => {
			if (
				event.personChanged ||
				event.personaChanged ||
				(event.success && event.mutation && event.command.startsWith('auth-'))
			)
				this.close();
		});
		const who = this.menu.querySelector('.who') as HTMLElement;
		const workspace = this.ownerDocument.createElement('span');
		workspace.className = 'workspace';
		workspace.textContent = shell.workspaceName;
		who.append(workspace);
		if (!shell.account) {
			this.#item('Sign in', () => dispatchAction(this.button, { action: 'sign-in' }));
		} else {
			const [avatarMod, session, listed] = await Promise.all([
				import('./avatar.js'),
				...(shell.identity
					? [
							kernel?.call<{ user?: { email?: string; image?: string | null } }>(
								'auth-session-get'
							),
							kernel?.call<Personas>('persona-list'),
						]
					: []),
			]);
			if (!this.isConnected) return;
			const user = (session as { data?: { user?: { email?: string; image?: string | null } } })
				?.data?.user;
			avatarMod.prependAvatar(this.shadowRoot, who, {
				name: shell.account,
				email: user?.email,
				image: user?.image,
			});
			if (shell.identity) {
				const group = this.menu.querySelector('.personas') as HTMLElement;
				const personas = (listed as { data?: Personas } | undefined)?.data;
				for (const { id, title } of personas?.personas ?? []) {
					const current = id === personas?.active;
					const item = this.#item(
						title,
						() => {
							if (!current) void kernel?.call('persona-set', { persona: id });
						},
						group
					);
					item.role = 'menuitemradio';
					item.ariaChecked = String(current);
					item.dataset.persona = id;
				}
				this.#item('Account', () => void kernel?.call('section-open', { section: 'account' }));
			}
			this.#item('Sign out', () => dispatchAction(this.button, { action: 'sign-out' }));
		}
		this.#items()
			.at(key === 'ArrowUp' ? -1 : 0)
			?.focus();
	}

	close(focus = true): void {
		this.remove();
		if (focus) this.button.focus();
	}

	keydown(event: KeyboardEvent): boolean {
		const items = this.#items();
		const at = items.indexOf(event.composedPath()[0] as HTMLElement);
		if (event.key === 'Escape') this.close();
		else if (event.key === 'Tab') this.close(false);
		else if (/^(ArrowDown|ArrowUp|Home|End)$/.test(event.key)) {
			const next =
				event.key === 'Home'
					? 0
					: event.key === 'End'
						? items.length - 1
						: (at + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
			items[next]?.focus();
		} else return true;
		return event.key === 'Tab';
	}
}

/** Keep the menu beside its trigger inside the visible navigation landmark. */
export async function openAccountMenu(
	shell: LoamShell,
	key?: string
): Promise<LoamAccountMenu | null> {
	const name = 'loam-account-menu';
	if (!customElements.get(name)) await LoamAccountMenu.define({ name, template, styles });
	const nav = shell.shadowRoot?.querySelector('loam-rail:not([hidden]),loam-tabbar:not([hidden])');
	const button = nav?.shadowRoot?.querySelector<HTMLButtonElement>('.account');
	if (!nav || !button) return null;
	const held = nav.shadowRoot?.querySelector<LoamAccountMenu>(name);
	if (held) {
		held.close();
		return null;
	}
	const menu = shell.ownerDocument.createElement(name) as LoamAccountMenu;
	menu.button = button;
	menu.toggleAttribute('compact', nav.localName === 'loam-tabbar');
	button.after(menu);
	await menu.open(shell, nav, key);
	return menu;
}
