/**
 * @fileoverview The `new` chunk (documents specification, 7): `loam-new-menu`, the project sidebar's
 * New menu, loaded on its first press or on the palette's first `new` query, so first paint holds the button
 * alone. A `violet-menu`, as APG's menu button pattern has it: Enter, Space, ArrowDown or a press on the
 * button opens it with focus on the first item, ArrowUp on the last; arrows, Home, End and type-ahead move; Enter or Space chooses; Escape closes it
 * and returns focus to the button, and Tab moves on. Its items are `new-list`'s as one plain list by name (D264):
 * a type is a line with its own name, one with several kinds or templates opens a second list of them (`new-kinds.ts`,
 * D271), as one does whose only kind has another name (D273), and a creator is a line (`new-lines.ts`). Choosing a template runs `document-create` with `recent: true` then
 * `document-open { preview: false }`, and focus goes to the new editor; choosing a creator runs its command, and
 * a failure is a `danger` toast. Every person's action here is a command, so an agent does the same by calling them.
 *
 * A document is made in a project (#5769). Outside one, New offers each type in One-offs, the project everybody shares
 * for small things: choosing one makes the document there, and the project the first time. The menu lists those last,
 * under `In One-offs`.
 */

import { css, FASTElement, html } from '@lushly-dev/fast-element';
import type { AppSummary, LoamKernel, ScopeV1 } from '@lushly-dev/loam-kernel';
import type { DocumentTypeV1, NewItemV1 } from '@lushly-dev/loam-sdk';
import '@lushly-dev/violet-elements/menu/define';
import '@lushly-dev/violet-elements/menu-item/define';
import type { VioletMenu } from '@lushly-dev/violet-elements/menu';
import { waits } from '../sections/late-answer.js';

/** What this chunk reads of the shell, so it imports nothing first paint holds but FAST (2.4). */
export interface NewHost {
	readonly kernel: LoamKernel | null;
	readonly shadowRoot: ShadowRoot | null;
	readonly ownerDocument: Document;
}

/**
 * What New can make, `title` being what it is called everywhere New is offered: here, or in One-offs, where `into` is
 * set. `of` is the type's name, for a template in its second list, and `ofIcon` its icon. `apart` is what it is called
 * where nothing above it says its type and another here has the same title (D273).
 */
export type NewChoice = NewItemV1 & { into?: string; of?: string; ofIcon?: string; apart?: string };

/**
 * `new-list` by name, and after it, outside a project, what One-offs takes (7). With `all`, also what an app that is not
 * connected would make, which nobody can choose (D271).
 */
export async function readNew(kernel: LoamKernel, all = false): Promise<NewChoice[]> {
	const [listed, types, apps, scope] = await Promise.all([
		kernel.call<{ items: NewItemV1[] }>('new-list'),
		kernel.call<{ types: DocumentTypeV1[] }>('document-type-list', { all: true }),
		kernel.call<{ apps: Pick<AppSummary, 'instance' | 'title' | 'state'>[] }>('app-list'),
		kernel.call<{ scope: ScopeV1 }>('scope-get'),
	]);
	const items: NewChoice[] = listed.data?.items ?? [];
	const byType = new Map((types.data?.types ?? []).map((type) => [type.id, type]));
	const appOf = new Map((apps.data?.apps ?? []).map((app) => [app.instance, app]));
	const at = scope.data?.scope;
	// With the types unread, nothing says which are made in a project.
	if (types.data && at && at.project === undefined)
		items.push(...(await (await import('./new-there.js')).madeThere(kernel, at, byType, appOf)));
	const offered = all
		? items
		: items.filter((item) => item.kind === 'creator' || item.unavailable === undefined);
	const lines = offered.map((item) => {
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
			const name = shared ? `${line.name} from ${appOf.get(app)?.title ?? app}` : line.name;
			const kinds = type?.templates ?? [];
			// The one kind a connected app declares counts too, where it has a name of its own (D273).
			const listed =
				kinds.length > 1 ||
				(type?.editorKind === 'mounted' && kinds.some(({ title }) => title !== type.title));
			return {
				...line,
				name,
				item: { ...item, ...(type && listed ? { of: name, ofIcon: type.icon } : { title: name }) },
			};
		})
		.sort(
			(a, b) =>
				Number(!!a.item.into) - Number(!!b.item.into) ||
				a.name.localeCompare(b.name) ||
				(a.type?.id ?? '').localeCompare(b.type?.id ?? '') ||
				a.at - b.at
		)
		.map(({ item }, _, all) =>
			item.of &&
			all.some(
				({ item: other }) =>
					other !== item && other.title === item.title && other.into === item.into
			)
				? { ...item, apart: `${item.title} (${item.of})` }
				: item
		);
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
	// A second press can come while the first choice still loads its code.
	const { goesOn, end } = waits();
	try {
		const { makeNew } = await import('./run-new.js');
		await makeNew(host, item, call, goesOn, (await at)?.data?.scope);
	} catch {
		await call('toast-show', {
			tone: 'danger',
			message: `${item.title} could not be created. Reload the page`,
		});
	} finally {
		end();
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
	violet-menu-item {
		font-size: var(--violet-type-body-size);
		line-height: var(--violet-type-body-line);
	}
	/* A name is as long as its app makes it: it wraps, and pushes neither the arrow nor the reason out of sight. */
	violet-menu-item::part(control) {
		min-block-size: var(--violet-size-target-natural);
		padding-block: var(--violet-space-inline-hairline);
		color: var(--violet-color-text-primary);
		white-space: normal;
		overflow-wrap: anywhere;
	}
	violet-menu-item::part(control):focus-visible {
		outline: var(--violet-shell-size-focus) solid var(--violet-color-focus-ring);
		outline-offset: calc(-1 * var(--violet-shell-size-focus));
	}
	violet-menu-item[disabled]::part(control) {
		opacity: 1;
		color: var(--violet-color-text-secondary);
	}
	/* The label holds the reason, which has to stay readable. */
	violet-menu-item[disabled]::part(label) {
		opacity: 1;
	}
	/* As a row of the panel says it, under the name. */
	.why {
		display: block;
		font-size: var(--violet-type-label-size);
		line-height: var(--violet-type-label-line);
	}
	/* Heard between the two, and not seen. */
	.stop {
		position: absolute;
		clip-path: inset(50%);
	}
	.heading {
		padding-block: var(--violet-space-stack-tight) 0;
		padding-inline: var(--violet-space-inline-group);
		color: var(--violet-color-text-secondary);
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
		const reading = readNew(kernel, true);
		this.#reading = reading;
		const lines = import('./new-lines.js');
		let here = false;
		let list: (() => Node) | undefined;
		try {
			const offer = await reading;
			list = await (await lines).linesOf(this, offer);
		} finally {
			// Not once the person has changed, or the project: a press since then has a read of its own.
			here = this.#reading === reading;
			if (here) this.#reading = null;
		}
		if (!here || !this.isConnected || !this.goesOn()) return;
		this.menu.replaceChildren(list());
		// The menu's own way to open with focus on its first or last item, as those keys on its trigger do.
		this.menu.handleTriggerKeydown(new KeyboardEvent('keydown', { key: this.#key }));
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
