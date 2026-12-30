/**
 * @fileoverview `loam-keys-section` (app keys amendment, 8), the settings tree's Keys entry: which AI services have one of the
 * person's own keys, and which key each app uses. The host that serves this page keeps the keys (`ModelKeysV1`), and there is
 * no key in what it says. A key is typed in a window of the host's, so this reads again when the person comes back to it.
 */

import type { LoamKernel, ModelKeyListV1, ModelKeysV1 } from '@lushly-dev/loam-kernel';
import { ownerTitle } from '@lushly-dev/loam-kernel/owner-title';
import { button, el, SettingsElement } from './parts.js';
import type { TrustRecordV1 } from './trusted-apps.js';

const KEYS_SECTION_ELEMENT = 'loam-keys-section';

type Service = ModelKeyListV1['services'][number];
type App = ModelKeyListV1['apps'][number];
type Answer = Awaited<ReturnType<ModelKeysV1['read']>>;

/** Both lines are whole sentences, as the host writes them. */
const failed = ({ error }: Answer): string =>
	[error?.message, error?.suggestion].filter(Boolean).join(' ') || 'Try again.';

const either = (names: readonly string[]): string =>
	new Intl.ListFormat('en', { type: 'disjunction' }).format(names);

/** `Not added`, or when the key was saved, as the person's own locale writes a day. */
export function savedWords({ saved, checked }: Pick<Service, 'saved' | 'checked'>): string {
	if (saved === null) return 'Not added';
	const day = new Date(saved);
	const when = Number.isNaN(day.getTime())
		? ''
		: ` ${new Intl.DateTimeFormat(undefined, { dateStyle: 'long' }).format(day)}`;
	return `Saved${when}${checked ? '' : ', not tested yet'}`;
}

/** What an app's row says of its key, and which services it can choose from now. */
export function appWords(
	app: App,
	services: readonly Service[]
): { note: string; choices: Service[] } {
	const works = services.filter(({ id }) => app.services.includes(id));
	const names = either(works.map(({ title }) => title));
	const use = `Asks for a key to ${app.use}.`;
	if (!app.lent)
		return {
			note: `${use} It runs outside Loam, so it can’t use the keys here.`,
			choices: [],
		};
	const choices = works.filter(({ saved }) => saved !== null);
	return {
		note:
			choices.length > 0
				? `${use} Works with ${names}.`
				: `${use} Needs ${works.length === 1 ? `${/^[AEIOU]/.test(names) ? 'an' : 'a'} ${names} key` : `a key from ${names}`}.`,
		choices,
	};
}

export class LoamKeysSection extends SettingsElement {
	kernel: LoamKernel | null = null;
	apps: ReadonlyArray<{ instance: string; title: string }> = [];
	/** Set as every panel's is. Keys are the person's, on this computer, whatever project shows. */
	scope: { workspace: string; project?: string } = { workspace: '' };
	#keys: ModelKeysV1 | undefined;
	#list: ModelKeyListV1 | undefined;
	#reads = 0;
	#settled = false;
	/** By service, the `saved` it had when the person opened the window for a key. */
	#opened = new Map<string, string | null>();
	/** The service whose key the person is asked about before it goes. */
	#removing: string | undefined;
	/** After the lists, so that what it says moves nothing the person is about to press. */
	#status = el('p', { class: 'status', role: 'status', 'aria-live': 'polite' });
	#body = el('div', { class: 'fields' });

	constructor() {
		super();
		const sheet = new CSSStyleSheet();
		// The words wrap, and the controls stay beside them.
		sheet.replaceSync('.grow{flex:1 1 12rem;padding-inline-end:var(--violet-space-inline-group)}');
		this.shadowRoot?.adoptedStyleSheets.push(sheet);
	}

	connectedCallback(): void {
		const root = this.shadowRoot as ShadowRoot;
		if (root.childElementCount === 0)
			root.append(el('div', { class: 'section' }, this.#body, this.#status));
		window.addEventListener('focus', this.#back);
		document.addEventListener('visibilitychange', this.#back);
	}

	disconnectedCallback(): void {
		window.removeEventListener('focus', this.#back);
		document.removeEventListener('visibilitychange', this.#back);
	}

	/** The person may have saved a key in the other window. */
	#back = (): void => {
		if (document.visibilityState === 'visible') void this.read();
	};

	#title = (instance: string): string =>
		this.apps.some((app) => app.instance === instance) ? ownerTitle(this.apps, instance) : instance;

	/**
	 * Tell the host of each app an owner took their trust from in any other way than the switch, which tells it itself: before
	 * there were keys, or by a command. The host picks a key for an app that its deployment reviewed, and doesn't hear of an
	 * owner's no. Before anything shows, so before a key can be added here.
	 */
	async #settle(keys: ModelKeysV1): Promise<Answer> {
		let answer = await keys.read();
		if (!answer.success || !answer.data || this.#settled) return answer;
		const read = await this.kernel?.call<{ apps: TrustRecordV1[] }>(
			'workspace-app-list',
			{},
			{ scope: this.scope }
		);
		if (!read?.success || !read.data) return { success: false };
		for (const { id, overrides } of read.data.apps)
			if (
				overrides.trusted === false &&
				answer.data.apps.some(
					({ instance, uses, picked }) => instance === id && (uses === null || picked)
				)
			) {
				answer = await keys.choose(id, null);
				if (!answer.success || !answer.data) return answer;
			}
		this.#settled = true;
		return answer;
	}

	async read(): Promise<void> {
		const reads = ++this.#reads;
		const answer = await this.#ask((keys) => this.#settle(keys));
		if (reads !== this.#reads) return;
		if (answer.success && answer.data) this.#show(answer.data);
		else {
			const again = this.shadowRoot?.activeElement?.id === 'keys-again';
			this.#list = undefined;
			this.#body.replaceChildren(
				el('p', { class: 'error', role: 'alert' }, `The keys could not be read. ${failed(answer)}`),
				el(
					'div',
					{},
					button('Try again', () => this.read(), { id: 'keys-again' })
				)
			);
			if (again) this.shadowRoot?.getElementById('keys-again')?.focus();
		}
	}

	async #ask(what: (keys: ModelKeysV1) => Promise<Answer>): Promise<Answer> {
		try {
			this.#keys ??= await this.kernel?.modelKeys?.();
			if (this.#keys) return await what(this.#keys);
		} catch {}
		return { success: false };
	}

	/** Make a change, say how it went, and show what the host then says. `not` comes before the host's own words of a failure. */
	async #change(
		what: (keys: ModelKeysV1) => Promise<Answer>,
		done: string,
		not: string
	): Promise<void> {
		const reads = ++this.#reads;
		const answer = await this.#ask(what);
		this.#status.textContent = answer.success ? done : `${not}${failed(answer)}`;
		// A read that began meanwhile may have been answered before the change was made.
		if (reads === this.#reads && answer.success && answer.data) this.#show(answer.data, true);
		else {
			this.#list = undefined;
			await this.read();
		}
	}

	/** Draw `list` if it says something new, or `again`. The control that had the focus keeps it, or the one in its place. */
	#show(list: ModelKeyListV1, again = false): void {
		if (!again && JSON.stringify(list) === JSON.stringify(this.#list)) return;
		this.#list = list;
		for (const { id, title, saved } of list.services)
			if (this.#opened.has(id) && this.#opened.get(id) !== saved) {
				this.#opened.delete(id);
				if (saved !== null) this.#status.textContent = `The ${title} key is saved.`;
			}
		if (list.services.every(({ id, saved }) => id !== this.#removing || saved === null))
			this.#removing = undefined;
		this.#draw();
	}

	#draw(focus = this.shadowRoot?.activeElement?.id): void {
		const list = this.#list;
		if (!list) return;
		this.#body.replaceChildren(
			el(
				'p',
				{},
				'A key is like a password for your account with an AI service. What apps make with it is charged to that account. Loam keeps it encrypted and never shows it to an app.'
			),
			el(
				'ul',
				{ class: 'list', 'aria-label': 'Keys' },
				...list.services.map((each) => this.#service(each, list))
			),
			el('h2', {}, 'Which key each app uses'),
			list.apps.length === 0
				? el('p', { class: 'note' }, 'No app here asks for a key.')
				: el(
						'ul',
						{ class: 'list', 'aria-label': 'Apps' },
						...list.apps.map((app) => this.#app(app, list))
					)
		);
		if (!focus) return;
		const root = this.shadowRoot;
		const next =
			root?.getElementById(focus) ??
			root?.getElementById(focus.replace(/^(keep|remove|replace)-/, 'add-')) ??
			root?.getElementById(focus.replace(/^(add|keep)-/, 'replace-')) ??
			this.#body.querySelector('button');
		next?.focus();
	}

	#row(name: HTMLElement, note: HTMLElement, ...controls: HTMLElement[]): HTMLElement {
		return el(
			'li',
			{ class: 'field' },
			el('div', { class: 'row' }, el('div', { class: 'grow' }, name, note), ...controls)
		);
	}

	#service(service: Service, list: ModelKeyListV1): HTMLElement {
		const { id, title, saved } = service;
		const name = el('h3', {}, title);
		const open = () => {
			this.#opened.set(id, saved);
			this.#keys?.add(id);
			this.#draw();
		};
		if (this.#removing === id && saved !== null) {
			const stop = list.apps
				.filter(({ uses }) => uses === id)
				.map((app) => this.#title(app.instance));
			const names = new Intl.ListFormat('en').format(stop);
			return this.#row(
				name,
				el(
					'p',
					{ id: `about-${id}` },
					`Remove the ${title} key?${stop.length > 0 ? ` ${names} ${stop.length === 1 ? 'stops' : 'stop'} using it.` : ''}`
				),
				button(
					'Remove key',
					() =>
						this.#change(
							(keys) => keys.remove(id),
							`The ${title} key is removed.`,
							// The host says whether the key is gone.
							''
						),
					{ id: `remove-${id}`, 'aria-describedby': `about-${id}` }
				),
				button(
					'Keep it',
					() => {
						this.#removing = undefined;
						this.#draw(`ask-${id}`);
					},
					{ id: `keep-${id}`, 'aria-describedby': `about-${id}` }
				)
			);
		}
		const note = el(
			'p',
			{ class: 'note', id: `note-${id}` },
			this.#opened.has(id)
				? `${saved === null ? '' : `${savedWords(service)}. `}Finish in the window that opened. No window? Allow pop-ups for Loam.`
				: savedWords(service)
		);
		// A person who can't see the row hears the note with its buttons, also again once one is pressed.
		const about = { 'aria-describedby': `note-${id}` };
		if (saved === null)
			return this.#row(
				name,
				note,
				button('Add key', open, {
					...about,
					id: `add-${id}`,
					class: 'action primary',
					'aria-label': `Add key for ${title}`,
				})
			);
		return this.#row(
			name,
			note,
			button('Replace', open, {
				...about,
				id: `replace-${id}`,
				'aria-label': `Replace the ${title} key`,
			}),
			button(
				'Remove',
				() => {
					this.#removing = id;
					this.#draw(`keep-${id}`);
				},
				{ ...about, id: `ask-${id}`, 'aria-label': `Remove the ${title} key` }
			)
		);
	}

	#app(app: App, list: ModelKeyListV1): HTMLElement {
		const id = `uses-${app.instance}`;
		const title = this.#title(app.instance);
		const { note, choices } = appWords(app, list.services);
		const name = el('h3', { id: `${id}-app` }, title);
		const about = el('p', { class: 'note', id: `${id}-note` }, note);
		if (choices.length === 0) return this.#row(name, about);
		const select = el(
			'select',
			{ id, 'aria-labelledby': `${id}-app`, 'aria-describedby': `${id}-note` },
			...choices.map((each) => el('option', { value: each.id }, each.title)),
			el('option', { value: '' }, 'None')
		) as HTMLSelectElement;
		select.value = app.uses ?? '';
		select.addEventListener('change', () => {
			const uses = select.value || null;
			const chosen = choices.find((each) => each.id === uses)?.title;
			void this.#change(
				(keys) => keys.choose(app.instance, uses),
				chosen ? `${title} uses the ${chosen} key.` : `${title} uses no key.`,
				`${title} was not changed. `
			);
		});
		return this.#row(name, about, select);
	}
}

/** Defines the panel once, and answers its tag. */
export function definePanel(): string {
	if (!customElements.get(KEYS_SECTION_ELEMENT))
		customElements.define(KEYS_SECTION_ELEMENT, LoamKeysSection);
	return KEYS_SECTION_ELEMENT;
}
