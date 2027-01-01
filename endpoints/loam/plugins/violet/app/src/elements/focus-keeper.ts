/**
 * @fileoverview Moves focus on when the control that has it is disabled or removed, which would
 * otherwise drop a keyboard user at the top of the page (#5849).
 */
import { Updates } from '@lushly-dev/fast-element';

const usable = (element: Element): boolean =>
	element.isConnected && !element.hasAttribute('disabled');

export class FocusKeeper {
	readonly #host: HTMLElement;
	readonly #next: (section: string) => string[];
	#root: ShadowRoot | null = null;
	/** The control that has focus, or had it when it was lost. */
	#held: Element | null = null;
	#section = '';

	/** `next` lists selectors for where focus goes from a section, by its `aria-label`. */
	constructor(host: HTMLElement, next: (section: string) => string[]) {
		this.#host = host;
		this.#next = next;
	}

	connect(): void {
		const root = this.#host.shadowRoot;
		if (!root || this.#root) return;
		this.#root = root;
		root.addEventListener('focusin', (event) => {
			this.#held = event.target as Element;
			this.#section = this.#held.closest('section')?.getAttribute('aria-label') ?? '';
		});
		root.addEventListener('focusout', (event) => {
			// A control that still works was left by the person.
			const left = event.target as Element;
			void Updates.next().then(() => {
				if (this.#held === left && usable(left) && root.activeElement !== left) this.#held = null;
			});
		});
	}

	/** Call after a change that can disable or remove a control. */
	async check(): Promise<void> {
		await Updates.next();
		const active = this.#root?.activeElement;
		if (!this.#held || usable(this.#held) || (active && usable(active))) return;
		const outside = document.activeElement;
		if (!active && outside && outside !== document.body) return;
		for (const selector of this.#next(this.#section)) {
			const target = this.#root?.querySelector<HTMLElement>(selector);
			if (!target) continue;
			target.focus();
			return;
		}
	}
}
