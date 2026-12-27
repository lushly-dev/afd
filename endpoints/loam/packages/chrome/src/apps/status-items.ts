/**
 * @fileoverview An app's status items in the status bar (phase 1 specification, 9.3): made once per app it
 * shows, in the manifest's order, a `loam-status-action` for one with a command, and their values read from
 * `app-get`, which answers for the active scope (phase 2 specification, 7.6). Each is updated in place, so
 * a status button keeps focus when its value changes. `loam-status-action` loads while the first app that has
 * one opens, and an item is text until it is here.
 */

import type { AppDetail, LoamKernel } from '@lushly-dev/loam-kernel';
import type { LoamStatusAction } from '../elements/status-action.js';
import type { LoamStatusItem } from '../elements/status-item.js';

/** What a `loam-status-action` dispatches when pressed: its command, which the shell runs. */
export const STATUS_ACTION_EVENT = 'loam-status-action';

/** One item as the manifest declares it under `ui.surfaces.status.items`. */
interface Declared {
	id: string;
	label: string;
	command?: string;
	priority?: number;
}

const hasButton = (declared: readonly Declared[]): boolean =>
	declared.some(({ command }) => command !== undefined);

const ACTION = 'loam-status-action';

export class StatusItems {
	#elements: HTMLElement[] = [];
	#for: string | null = null;
	/** Whether the button is defined, so an item with a command can be one. */
	#button = false;
	#loading: Promise<void> | null = null;
	/** Reads the showing app's items again, once the button they wait for is here. */
	#upgrade: (() => void) | null = null;

	/** Every element, to leave with the app. */
	get elements(): readonly HTMLElement[] {
		return this.#elements;
	}

	/** Forget them: the app left, and its elements with it. */
	clear(): void {
		this.#elements = [];
		this.#for = null;
	}

	/** Load what `declared` needs as its app starts to open, so its items are buttons from the first where they can be. */
	prepare(declared: readonly Declared[] = []): void {
		if (hasButton(declared)) void this.#load();
	}

	/** Ends once the button is defined or could not be; one that could not is tried again when next asked for. */
	#load(): Promise<void> {
		if (this.#button) return Promise.resolve();
		this.#loading ??= import('../elements/status-action.js')
			.then(({ defineStatusAction }) => defineStatusAction())
			.then(
				() => {
					this.#button = true;
				},
				() => {}
			)
			.finally(() => {
				this.#loading = null;
			});
		return this.#loading;
	}

	/**
	 * Make `instance`'s items in `bar` once, then show their values; `current` says it is still showing. It never waits
	 * for the button: an item with a command shows its value as text until that is here, when `again` asks for the read
	 * that makes it one.
	 */
	async read(
		kernel: LoamKernel,
		bar: HTMLElement,
		instance: string,
		declared: readonly Declared[],
		current: () => boolean,
		again: () => void
	): Promise<void> {
		if (declared.length === 0 || !current()) return;
		const detail = await kernel.call<AppDetail>('app-get', { instance });
		if (!current()) return;
		const values = detail.data?.statusItems ?? {};
		if (this.#for !== instance) {
			const anchor = bar.querySelector('.journal-status');
			const sorted = [...declared].sort(
				(a, b) => (a.priority ?? 0) - (b.priority ?? 0) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
			);
			for (const element of this.#elements) element.remove();
			this.#elements = sorted.map((item) => {
				const element = this.#make(kernel, bar, item);
				bar.insertBefore(element, anchor);
				return element;
			});
			this.#for = instance;
		} else if (this.#button) {
			// What was text until the button came. The others stay, so a screen reader on one keeps its place.
			this.#elements = this.#elements.map((element) => {
				const item = declared.find(({ id }) => id === element.dataset.statusItem);
				if (item?.command === undefined || element.localName === ACTION) return element;
				const button = this.#make(kernel, bar, item);
				element.replaceWith(button);
				return button;
			});
		}
		for (const element of this.#elements) {
			const value = values[element.dataset.statusItem as string] ?? '';
			if (element.textContent !== value) element.textContent = value;
		}
		if (this.#button || !hasButton(declared)) return;
		const asked = this.#upgrade !== null;
		// The last app read is the one that shows: one it replaced while the button loaded is not read again.
		this.#upgrade = () => {
			if (current()) again();
		};
		if (asked) return;
		void this.#load().then(() => {
			const upgrade = this.#upgrade;
			this.#upgrade = null;
			if (this.#button) upgrade?.();
		});
	}

	#make(kernel: LoamKernel, bar: HTMLElement, item: Declared): HTMLElement {
		const command = this.#button ? item.command : undefined;
		const element = bar.ownerDocument.createElement(
			command !== undefined ? ACTION : 'loam-status-item'
		) as LoamStatusItem;
		element.slot = 'end';
		element.dataset.statusItem = item.id;
		element.label = item.label;
		if (command !== undefined) {
			const action = element as unknown as LoamStatusAction;
			action.command = command;
			action.disabled =
				kernel.listCommands().find(({ name }) => name === command)?.needsInput === true;
		}
		return element;
	}
}
