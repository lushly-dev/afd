// Components for `component-state@1`'s fixtures (spec section 4.3): `s-good` and the other
// passing elements hold every rule, and each failing element breaks exactly one, named in its
// tag and in `state.test.ts`.

const emit = (host: HTMLElement, type: string, detail?: unknown) =>
	host.dispatchEvent(
		new CustomEvent(type, { detail: detail ?? null, bubbles: true, composed: true })
	);

/**
 * A value a person picks with one of two buttons: `value` is quiet when assigned, and a person's
 * pick of another value emits one `change` with `{ value }`.
 */
class Choice extends HTMLElement {
	protected current = 'a';
	connectedCallback(): void {
		if (this.shadowRoot) return;
		const root = this.attachShadow({ mode: 'open' });
		root.innerHTML =
			'<button data-pick="a">A</button><button data-pick="b">B</button><output></output>';
		root.addEventListener('click', (event) => {
			const pick = (event.target as Element).closest('[data-pick]')?.getAttribute('data-pick');
			if (pick) this.pick(pick);
		});
		this.render();
	}
	get value(): string {
		return this.current;
	}
	set value(next: string) {
		this.current = String(next);
		this.render();
		this.wrote();
	}
	/** After a script's write: nothing. */
	protected wrote(): void {}
	/** A person's pick. */
	protected pick(next: string): void {
		if (next === this.current) return;
		this.current = next;
		this.render();
		this.announce();
	}
	protected announce(): void {
		emit(this, 'change', { value: this.current });
	}
	protected render(): void {
		const output = this.shadowRoot?.querySelector('output');
		if (output) output.textContent = this.current;
	}
}

const define = (tag: string, element: CustomElementConstructor) => {
	if (!customElements.get(tag)) customElements.define(tag, element);
};

define('s-good', class extends Choice {});
define('s-no-person', class extends Choice {});
define('s-no-script', class extends Choice {});
define('s-no-claim', class extends Choice {});
/** No `state` or `stateless` in its guide. */
define('s-undeclared', class extends Choice {});
/** `stateless` in its guide. */
define('s-stateless', class extends Choice {});

/** Its own child's `change` stops inside its shadow tree, so only the host's leaves it. */
define(
	's-stops-child',
	class extends Choice {
		override connectedCallback(): void {
			super.connectedCallback();
			const root = this.shadowRoot as ShadowRoot;
			if (root.querySelector('i')) return;
			const inner = document.createElement('i');
			root.append(inner);
			inner.addEventListener('change', (event) => event.stopPropagation());
		}
		protected override announce(): void {
			emit(this.shadowRoot?.querySelector('i') as HTMLElement, 'change', { value: 'inner' });
			super.announce();
		}
	}
);

/** Assigning reads back other than assigned. */
define(
	's-not-applied',
	class extends Choice {
		override set value(next: string) {
			super.value = String(next).toUpperCase();
		}
		override get value(): string {
			return super.value;
		}
	}
);

/** A person's pick changes it and emits nothing. */
define(
	's-not-announced',
	class extends Choice {
		protected override announce(): void {}
	}
);

/** A person's pick emits `change` twice. */
define(
	's-twice',
	class extends Choice {
		protected override announce(): void {
			super.announce();
			super.announce();
		}
	}
);

/** A person's pick emits `change` without the value in its detail. */
define(
	's-detail',
	class extends Choice {
		protected override announce(): void {
			emit(this, 'change', { selected: this.current });
		}
	}
);

/** Picking the value it holds emits again. */
define(
	's-unchanged',
	class extends Choice {
		protected override pick(next: string): void {
			this.current = next;
			this.render();
			this.announce();
		}
	}
);

/** A script's write emits `change` a task later. */
define(
	's-noisy',
	class extends Choice {
		protected override wrote(): void {
			setTimeout(() => this.announce(), 0);
		}
	}
);

/** Takes part in forms under its `name`: a script's write changes the value it submits. */
class FormChoice extends Choice {
	static formAssociated = true;
	protected internals = this.attachInternals();
	override connectedCallback(): void {
		super.connectedCallback();
		this.submit();
	}
	get form(): HTMLFormElement | null {
		return this.internals.form;
	}
	/** Give the form the value it submits. */
	protected submit(): void {
		this.internals.setFormValue(this.current);
	}
	protected override wrote(): void {
		this.submit();
	}
	protected override announce(): void {
		this.submit();
		super.announce();
	}
}
define('s-form-good', class extends FormChoice {});
/** Held by a story that replaces `FormData` as its module loads (`s-form-patched.stories.ts`). */
define('s-form-patched', class extends FormChoice {});
/** Submits its value under another name than its own, as a control holding several values may. */
define(
	's-form-entries',
	class extends FormChoice {
		protected override submit(): void {
			const entries = new FormData();
			entries.set(`${this.getAttribute('name')}-choice`, this.current);
			this.internals.setFormValue(entries);
		}
	}
);
/** A script's write changes the property and not the value it submits. */
define(
	's-form-stale',
	class extends FormChoice {
		protected override wrote(): void {}
	}
);

/**
 * A text a person types into and commits, as a native text field: each edit emits `input`, and a
 * commit emits `change` for the edits since the last one.
 */
define(
	's-commit',
	class extends HTMLElement {
		#value = '';
		#edited = false;
		connectedCallback(): void {
			if (this.shadowRoot) return;
			const root = this.attachShadow({ mode: 'open' });
			root.innerHTML =
				'<button data-type>Type</button><button data-commit>Commit</button><output></output>';
			root.querySelector('[data-type]')?.addEventListener('click', () => {
				this.#value += 'x';
				this.#edited = true;
				this.#render();
				emit(this, 'input', { value: this.#value });
			});
			root.querySelector('[data-commit]')?.addEventListener('click', () => {
				if (!this.#edited) return;
				this.#edited = false;
				emit(this, 'change', { value: this.#value });
			});
			this.#render();
		}
		get value(): string {
			return this.#value;
		}
		set value(next: string) {
			this.#value = String(next);
			this.#edited = false;
			this.#render();
		}
		#render(): void {
			const output = this.shadowRoot?.querySelector('output');
			if (output) output.textContent = this.#value;
		}
	}
);

/**
 * An overlay whose `open` is a lifecycle entry: a person's toggle announces `open-change` with a
 * `reason`, and a script's write echoes once, a task later as the platform's `toggle` comes,
 * with no `reason`.
 */
class Overlay extends HTMLElement {
	protected current = false;
	connectedCallback(): void {
		if (this.shadowRoot) return;
		const root = this.attachShadow({ mode: 'open' });
		root.innerHTML = '<button data-toggle>Toggle</button><section hidden>Panel</section>';
		root.querySelector('[data-toggle]')?.addEventListener('click', () => this.toggleByPerson());
	}
	get open(): boolean {
		return this.current;
	}
	set open(next: boolean) {
		const value = Boolean(next);
		if (value === this.current) {
			this.unchanged();
			return;
		}
		this.current = value;
		this.render();
		setTimeout(() => this.echo(), 0);
	}
	/** Acts for a person: closes with the reason given. */
	requestClose(reason = 'trigger'): void {
		if (!this.current) return;
		this.current = false;
		this.render();
		emit(this, 'open-change', { open: false, reason });
	}
	protected unchanged(): void {}
	protected echo(): void {
		emit(this, 'open-change', { open: this.current });
	}
	protected toggleByPerson(): void {
		this.current = !this.current;
		this.render();
		emit(this, 'open-change', { open: this.current, reason: 'trigger' });
	}
	protected render(): void {
		const panel = this.shadowRoot?.querySelector('section');
		if (panel) panel.hidden = !this.current;
	}
}
define('s-overlay-good', class extends Overlay {});
/** A script's write echoes nothing. */
define(
	's-overlay-quiet',
	class extends Overlay {
		protected override echo(): void {}
	}
);
/** The echo of a script's write carries a reason. */
define(
	's-overlay-reason-echo',
	class extends Overlay {
		protected override echo(): void {
			emit(this, 'open-change', { open: this.current, reason: 'trigger' });
		}
	}
);
/** A person's toggle carries no reason. */
define(
	's-overlay-no-reason',
	class extends Overlay {
		protected override toggleByPerson(): void {
			this.current = !this.current;
			this.render();
			emit(this, 'open-change', { open: this.current });
		}
	}
);
/** A script's write echoes twice. */
define(
	's-overlay-twice',
	class extends Overlay {
		protected override echo(): void {
			super.echo();
			super.echo();
		}
	}
);
/** A script's write that changes nothing echoes. */
define(
	's-overlay-echo-unchanged',
	class extends Overlay {
		protected override unchanged(): void {
			setTimeout(() => this.echo(), 0);
		}
	}
);
/** A script's write echoes and emits `dismiss` beside it. */
define(
	's-overlay-extra',
	class extends Overlay {
		protected override echo(): void {
			super.echo();
			emit(this, 'dismiss');
		}
	}
);

/**
 * Its child's `select-request` leaks out of the host beside its own `change`, as a segment's did
 * from `violet-segmented-control`. The manifest lists that event on the child's tag only.
 */
define(
	's-leaks-child',
	class extends Choice {
		protected override announce(): void {
			const root = this.shadowRoot as ShadowRoot;
			const child =
				root.querySelector('s-option') ?? root.appendChild(document.createElement('s-option'));
			emit(child as HTMLElement, 'select-request', { value: this.current });
			super.announce();
		}
	}
);

/**
 * A range whose `start` and `end` share `change`: one button moves both and names only `start` in
 * the detail, so `end`'s change goes unannounced (spec section 2, one emission holds each).
 */
define(
	's-range',
	class extends HTMLElement {
		#start = 1;
		#end = 5;
		connectedCallback(): void {
			if (this.shadowRoot) return;
			const root = this.attachShadow({ mode: 'open' });
			root.innerHTML =
				'<button data-move>Move</button><button data-end>End</button><output></output>';
			root.querySelector('[data-move]')?.addEventListener('click', () => {
				this.#start += 1;
				this.#end += 1;
				this.#render();
				emit(this, 'change', { start: this.#start });
			});
			root.querySelector('[data-end]')?.addEventListener('click', () => {
				this.#end += 1;
				this.#render();
				emit(this, 'change', { end: this.#end });
			});
			this.#render();
		}
		get start(): number {
			return this.#start;
		}
		set start(next: number) {
			this.#start = Number(next);
			this.#render();
		}
		get end(): number {
			return this.#end;
		}
		set end(next: number) {
			this.#end = Number(next);
			this.#render();
		}
		#render(): void {
			const output = this.shadowRoot?.querySelector('output');
			if (output) output.textContent = `${this.#start}-${this.#end}`;
		}
	}
);
