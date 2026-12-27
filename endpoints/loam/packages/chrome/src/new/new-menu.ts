/**
 * @fileoverview The `new` chunk (documents specification, 7): `loam-new-menu`, the project sidebar's
 * New menu, loaded on its first press or on the palette's first `new` query, so first paint holds the button
 * alone. A `violet-menu`, as APG's menu button pattern has it: Enter, Space, ArrowDown or a press on the
 * button opens it with focus on the first item, ArrowUp on the last; arrows, Home, End and type-ahead move; Enter or Space chooses; Escape closes it
 * and returns focus to the button, and Tab moves on. Its items are `new-list`'s as one plain list by name (D264):
 * a type with one template is a line with the type's own name, one with several is its name with its templates
 * under it, and a creator is a line. Choosing a template runs `document-create` with `recent: true` then
 * `document-open { preview: false }`, and focus goes to the new editor; choosing a creator runs its command, and
 * a failure is a `danger` toast. Every person's action here is a command, so an agent does the same by calling them.
 *
 * A document is made in a project (#5769). Outside one, New offers each type in One-offs, the project everybody shares
 * for small things: choosing one makes the document there, and the project the first time. The menu lists those last,
 * under `In One-offs`.
 */

import { css, FASTElement, html } from '@lushly-dev/fast-element';
import type { LoamKernel, ProjectV1, ScopeV1 } from '@lushly-dev/loam-kernel';
import type { DocumentTypeV1, NewItemV1 } from '@lushly-dev/loam-sdk';
import '@lushly-dev/violet-elements/menu/define';
import '@lushly-dev/violet-elements/menu-item/define';
import type { VioletMenu } from '@lushly-dev/violet-elements/menu';
import { ONE_OFFS } from './one-offs.js';

/** What this chunk reads of the shell, so it imports nothing first paint holds but FAST (2.4). */
export interface NewHost {
	readonly kernel: LoamKernel | null;
	readonly shadowRoot: ShadowRoot | null;
	readonly ownerDocument: Document;
}

/**
 * What New can make, `title` being what it is called everywhere New is offered: here, or in One-offs, where `into` is
 * set. `of` is the type's name, for one of its several templates.
 */
export type NewChoice = NewItemV1 & { into?: string; of?: string };

/** `new-list` by name, and after it, outside a project, what One-offs takes (7). */
export async function readNew(kernel: LoamKernel): Promise<NewChoice[]> {
	const [listed, types, apps, scope] = await Promise.all([
		kernel.call<{ items: NewItemV1[] }>('new-list'),
		kernel.call<{ types: DocumentTypeV1[] }>('document-type-list', { all: true }),
		kernel.call<{ apps: Array<{ instance: string; title: string }> }>('app-list'),
		kernel.call<{ scope: ScopeV1 }>('scope-get'),
	]);
	const items: NewChoice[] = listed.data?.items ?? [];
	const byType = new Map((types.data?.types ?? []).map((type) => [type.id, type]));
	const titles = new Map((apps.data?.apps ?? []).map((app) => [app.instance, app.title]));
	const at = scope.data?.scope;
	// With the types unread, nothing says which are made in a project.
	if (types.data && at && at.project === undefined) {
		const { data: shared } = await kernel.call<ProjectV1>('project-get', {
			project: ONE_OFFS.slug,
		});
		// As New there has them; until there is one, as the types come.
		const there = shared
			? (
					await kernel.call<{ items: NewItemV1[] }>(
						'new-list',
						{},
						{ scope: { ...at, project: shared.id } }
					)
				).data?.items
			: [...byType.values()].flatMap(({ id: type, icon, templates }) =>
					templates.map(
						({ id: template, title }): NewItemV1 => ({
							kind: 'document',
							type,
							template,
							title,
							icon,
							recent: false,
						})
					)
				);
		for (const item of there ?? [])
			if (item.kind === 'document' && !byType.get(item.type)?.scopeLevels.includes('workspace'))
				items.push({ ...item, into: shared?.name ?? ONE_OFFS.name });
	}
	const lines = items.map((item) => {
		const type = item.kind === 'document' ? byType.get(item.type) : undefined;
		return {
			item,
			type,
			name: type?.title ?? item.title,
			app: (item.kind === 'creator' ? item.instance : type?.instance) ?? '',
			at:
				type?.templates.findIndex(({ id }) => item.kind === 'document' && id === item.template) ??
				0,
		};
	});
	return lines
		.map((line) => {
			const { item, type, app } = line;
			// Two apps may each make a type of the same name: then each line says whose.
			const shared = lines.some((other) => other.name === line.name && other.app !== app);
			const name = shared ? `${line.name} from ${titles.get(app) ?? app}` : line.name;
			const several = type && type.templates.length > 1;
			return { ...line, name, item: { ...item, ...(several ? { of: name } : { title: name }) } };
		})
		.sort(
			(a, b) =>
				Number(!!a.item.into) - Number(!!b.item.into) ||
				a.name.localeCompare(b.name) ||
				(a.type?.id ?? '').localeCompare(b.type?.id ?? '') ||
				a.at - b.at
		)
		.map(({ item }) => item);
}

/**
 * Make what was chosen, as whoever chose it and in the scope they were `at`, wherever they go while this loads. Once
 * somebody else is here `call` is refused, also where it would tell them of it. Whoever waits between the choice and
 * this, as the palette does, gives the `call` and the `at` they made before it.
 */
export async function runNew(
	host: NewHost,
	item: NewChoice,
	call = host.kernel?.personCall(),
	at = call?.<{ scope: ScopeV1 }>('scope-get')
): Promise<void> {
	if (!call) return;
	try {
		const { makeNew } = await import('./run-new.js');
		await makeNew(host, item, call, (await at)?.data?.scope);
	} catch {
		await call('toast-show', {
			tone: 'danger',
			message: `${item.title} could not be created. Reload the page`,
		});
	}
}

const template = html<LoamNewMenu>`<violet-menu label="New"></violet-menu>`;

/*
 * New slots no trigger into its menu, so the menu's anchor is the button's box only when it fills the host. Left empty,
 * it has no size: the panel opens over the button, and WebKit neither paints the panel nor gives it the pointer (#4572).
 */

const styles = css`
	/* Over the New button, so the menu's panel opens from it; the panel alone takes the pointer. */
	:host {
		position: absolute;
		inset: 0;
		pointer-events: none;
	}
	violet-menu {
		display: block;
		block-size: 100%;
		--violet-menu-background: var(--violet-color-surface-floating);
		--violet-menu-shadow: var(--violet-shadow-floating);
		--violet-menu-border-color: var(--violet-color-border-subtle);
		--violet-menu-radius: var(--violet-radius-floating);
		--violet-menu-padding: var(--violet-space-inline-hairline);
		--violet-menu-gap: var(--violet-space-inline-hairline);
		--violet-menu-min-inline-size: calc(var(--violet-shell-size-sidebar-min) * 1.1);
	}
	violet-menu::part(anchor) {
		display: flex;
		block-size: 100%;
	}
	violet-menu::part(panel) {
		pointer-events: auto;
		color: var(--violet-color-text-primary);
	}
	/*
	 * violet-menu-item reads two surfaces that are not contract ids, whose white fallbacks fail contrast in
	 * dark: the hover's and the pressed state's contract colors stand in, as the palette's options do.
	 */
	violet-menu-item {
		--violet-color-surface-highlight: var(--violet-color-surface-subtle);
		--violet-color-surface-pressed: var(--violet-color-action-secondary-pressed);
	}
	violet-menu-item,
	.type {
		font-size: var(--violet-type-body-size);
		line-height: var(--violet-type-body-line);
	}
	violet-menu-item::part(control) {
		min-block-size: var(--violet-size-target-natural);
		color: var(--violet-color-text-primary);
	}
	violet-menu-item::part(control):focus-visible {
		outline: var(--violet-shell-size-focus) solid var(--violet-color-focus-ring);
		outline-offset: calc(-1 * var(--violet-shell-size-focus));
	}
	violet-menu-item[disabled]::part(control) {
		opacity: 1;
		color: var(--violet-color-text-secondary);
	}
	/* A type with several templates: its name, where an item has its own, and they are set in under it. */
	.type {
		display: flex;
		align-items: center;
		gap: calc(var(--violet-space-inline-tight) * 2);
		min-block-size: var(--violet-size-target-natural);
	}
	.type ~ violet-menu-item {
		margin-inline-start: calc(var(--violet-type-body-size) + var(--violet-space-inline-tight) * 2);
	}
	.heading,
	.type {
		padding-inline: var(--violet-space-inline-group);
		color: var(--violet-color-text-secondary);
	}
	.heading {
		padding-block: var(--violet-space-stack-tight) 0;
		font-size: var(--violet-type-label-size);
		line-height: var(--violet-type-label-line);
		font-weight: var(--violet-weight-semibold);
	}
	.line {
		margin: var(--violet-space-stack-tight) var(--violet-space-inline-group);
		border-block-start: 1px solid var(--violet-color-border-subtle);
	}
	@media (forced-colors: active) {
		.heading,
		.type,
		violet-menu-item::part(control) {
			color: CanvasText;
		}
		violet-menu-item[disabled]::part(control) {
			color: GrayText;
		}
		violet-menu-item::part(control):focus-visible {
			outline-color: Highlight;
		}
	}
	@media (prefers-reduced-motion: reduce) {
		violet-menu-item::part(control) {
			transition: none;
		}
	}
`;

export class LoamNewMenu extends FASTElement {
	host: NewHost | null = null;
	/** Makes a folder, where there is a project to hold one: offered last, after what makes a document (#6078). */
	folder: (() => void) | undefined;
	/** Whether it may still take focus once it has read what it offers. */
	goesOn = (): boolean => true;
	/** The New button, whose `aria-expanded` follows the menu and which focus returns to. */
	button: HTMLButtonElement | null = null;
	/** A press of the button that closed the open menu, by light dismiss, opens nothing. */
	#pressClosed = false;
	/** The click that ended such a press: the open it asks for, which comes later, after the import, is skipped. */
	#skip = false;
	/** What it reads now, and the key of the last press. */
	#reading: Promise<NewChoice[]> | null = null;
	#key = '';
	#watch = new AbortController();
	#off?: () => void;

	override disconnectedCallback(): void {
		this.#off?.();
		this.#watch.abort();
		super.disconnectedCallback();
	}

	get menu(): VioletMenu {
		return this.shadowRoot?.querySelector('violet-menu') as VioletMenu;
	}

	override connectedCallback(): void {
		super.connectedCallback();
		// A template selected from a previous person's or project's menu must never create here.
		this.#off = this.host?.kernel?.subscribe?.((event) => {
			// A sign-in or sign-out on this computer's own page marks no change of actor.
			const signed = event.success && event.mutation && event.command.startsWith('auth-');
			if (event.scopeChanged || event.actorChanged || signed) {
				this.#reading = null;
				this.menu.hide();
				this.menu.replaceChildren();
			}
		});
		this.menu.addEventListener('open-change', (event) => {
			const open = (event as CustomEvent<{ open: boolean }>).detail.open;
			this.button?.setAttribute('aria-expanded', String(open));
			// Opened: no press closed it. Closed by a press's light dismiss, its click comes next and reads it.
			if (open) {
				this.#pressClosed = false;
				return;
			}
			// Escape and a choice leave focus in the closed menu or on the page: it goes back to the button.
			const active = this.ownerDocument.activeElement;
			if (
				active === this.ownerDocument.body ||
				this.shadowRoot?.activeElement ||
				this.contains(active)
			) {
				this.button?.focus();
			}
		});
	}

	/** Watch the button for a press that closes the open menu, so that press does not open it again. */
	watch(button: HTMLButtonElement): void {
		this.button = button;
		button.addEventListener('pointerdown', () => {
			this.#pressClosed = this.menu?.open === true;
		});
		// The click, in the same task as its pointerup, takes the press's mark for the open it asks for; a press
		// dragged off the button, with no click, leaves nothing behind.
		button.addEventListener('click', () => {
			this.#skip = this.#pressClosed;
			this.#pressClosed = false;
		});
		// A pointerup off the button is not the button's: heard on the window, in capture.
		window.addEventListener(
			'pointerup',
			() => {
				setTimeout(() => {
					this.#pressClosed = false;
				});
			},
			{ capture: true, signal: this.#watch.signal }
		);
	}

	/**
	 * Read what New offers here, render it, and open with focus on the first item, or the last for ArrowUp. A press while it
	 * reads shares that read, and its key is the one that counts.
	 */
	async open(key = 'ArrowDown'): Promise<void> {
		const kernel = this.host?.kernel;
		const skip = this.#skip;
		this.#skip = false;
		if (skip || !kernel) return;
		this.#key = key;
		if (this.#reading) return;
		const reading = readNew(kernel);
		this.#reading = reading;
		let here = false;
		const offer = await reading.finally(() => {
			// Not once the person has changed, or the project: a press since then has a read of its own.
			here = this.#reading === reading;
			if (here) this.#reading = null;
		});
		if (!here || !this.isConnected || !this.goesOn()) return;
		this.#render(offer);
		// The menu's own way to open with focus on its first or last item, as those keys on its trigger do.
		this.menu.handleTriggerKeydown(new KeyboardEvent('keydown', { key: this.#key }));
	}

	/** The items by the DOM API: their text is untrusted (D8). */
	#render(offer: NewChoice[]): void {
		const doc = this.ownerDocument;
		const part = (name: string, role: string, ...inside: Array<Node | string>) => {
			const made = doc.createElement('div');
			made.className = name;
			made.role = role;
			made.append(...inside);
			return made;
		};
		const iconOf = (name: string) => {
			const icon = doc.createElement('violet-icon');
			icon.setAttribute('icon', name);
			icon.setAttribute('decorative', '');
			icon.slot = 'before';
			return icon;
		};
		const item = (text: string, choose?: () => void, icon?: string) => {
			const made = doc.createElement('violet-menu-item');
			made.textContent = text;
			if (icon) made.prepend(iconOf(icon));
			if (choose) made.addEventListener('invoke', choose);
			else made.setAttribute('disabled', '');
			return made;
		};
		const line = () => part('line', 'separator');
		/** A group a screen reader names as the page does, by its first line. */
		const group = (name: string, ...inside: Array<Node | string>) => {
			const title = part(name, 'presentation', ...inside);
			const made = part('', 'group', title);
			made.ariaLabel = title.textContent;
			return made;
		};
		const list = doc.createDocumentFragment();
		let place: Node = list;
		let there = false;
		let type: { id: string; group: HTMLElement } | undefined;
		for (const row of offer) {
			if (row.into && !there) {
				there = true;
				place = list.appendChild(group('heading', `In ${row.into}`));
			}
			const made = item(
				row.title,
				() => {
					if (this.host) void runNew(this.host, row);
				},
				row.of === undefined ? row.icon : undefined
			);
			made.dataset.new = row.kind === 'creator' ? row.command : `${row.type}/${row.template}`;
			if (row.kind === 'creator' || row.of === undefined) {
				place.appendChild(made);
				continue;
			}
			if (type?.id !== row.type) {
				type = { id: row.type, group: group('type', iconOf(row.icon), row.of) };
				place.appendChild(type.group);
			}
			type.group.append(made);
		}
		const { folder } = this;
		if (offer.length === 0) list.append(item('No document templates available'));
		if (there)
			list.append(
				line(),
				item('Choose a project instead', () => {
					void this.host?.kernel?.call('section-open', { section: 'projects' });
				})
			);
		if (folder) {
			const made = item('Folder', folder, 'system/folder');
			made.dataset.new = 'folder';
			list.append(line(), made);
		}
		this.menu.replaceChildren(list);
	}
}

export const newMenuDefinition = { name: 'loam-new-menu', template, styles } as const;

let defined: Promise<unknown> | undefined;
const define = (): Promise<unknown> => {
	defined ??= customElements.get(newMenuDefinition.name)
		? Promise.resolve()
		: Promise.resolve(LoamNewMenu.define(newMenuDefinition));
	return defined;
};

/** Create the menu beside the project sidebar's button on its first press. */
export async function openNew(
	shell: NewHost,
	holder: HTMLElement,
	key?: string,
	folder?: () => void,
	goesOn = (): boolean => true
): Promise<void> {
	await define();
	const button = holder.querySelector('button');
	if (!holder.isConnected || !button) return;
	let menu = holder.querySelector<LoamNewMenu>(newMenuDefinition.name);
	if (!menu) {
		menu = shell.ownerDocument.createElement(newMenuDefinition.name) as LoamNewMenu;
		menu.host = shell;
		menu.watch(button);
		holder.append(menu);
	}
	menu.folder = folder;
	menu.goesOn = goesOn;
	await menu.open(key);
}
