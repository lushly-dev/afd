/**
 * @fileoverview The control registry: the controls an application binds on one screen, each
 * with the `rev` the registry issues for it (the specification's section 3).
 */

import type { CommandContext } from '@lushly-dev/afd-server/define';
import type { ControlHandler, ControlState, ControlValue } from './types.js';
import { copyValue, holdsValue, normalizeState, sameState, sameValue } from './values.js';

/** Who changed a control (matches `@lushly-dev/afd-core`'s `Actor`). */
export type ControlActor = NonNullable<CommandContext['actor']>;

/**
 * How a control changed:
 * - `'set'` — written by `control-set`
 * - `'restore'` — put back by `control-restore`
 * - `'control'` — changed directly on the control (outside a command), e.g. by a person typing
 */
export type ControlChangeSource = 'set' | 'restore' | 'control';

/**
 * Notice emitted by {@link ControlRegistry.onChange} whenever a non-secret control's value
 * changes. Never emitted for a secret, and never shares mutable arrays or objects with the
 * registry.
 */
export interface ControlChangeNotice {
	id: string;
	value: ControlValue;
	previous: ControlValue;
	rev: string;
	actor?: ControlActor;
	source: ControlChangeSource;
}

/** Listener registered with {@link ControlRegistry.onChange}. */
export type ControlChangeListener = (notice: ControlChangeNotice) => void;

/** Options for {@link ControlRegistry}. */
export interface ControlRegistryOptions {
	/** Issues the tokens revs are made of. Tests pass a counter; the default is random. */
	token?: () => string;
}

/** The screen a registry is, and the command its form is for. */
export interface ControlScreen {
	name?: string;
	command?: string;
}

/** A handler's `read` threw. The commands turn it into `INTERNAL_ERROR`. */
export class ControlReadError extends Error {
	constructor(
		readonly id: string,
		readonly reason: string
	) {
		super(`${id} could not be read: ${reason}`);
		this.name = 'ControlReadError';
	}
}

/** What a thrown value says, as an error's message. */
export function thrownMessage(thrown: unknown): string {
	return thrown instanceof Error ? thrown.message : String(thrown);
}

/** One bound control, and what the registry recorded the last time it read it. */
export interface BoundControl {
	readonly id: string;
	readonly handler: ControlHandler;
	/** Internal liveness probe for DOM-bound controls; false unregisters and cleans up. */
	readonly isConnected?: () => boolean;
	/** Internal teardown invoked when `isConnected()` reports the element left the document. */
	readonly onDisconnect?: () => void;
	/** Unset until the control is first observed. */
	rev?: string;
	/** A copy of the last state read. */
	copy?: ControlState;
	/**
	 * For the last `control-set` to write it: the value it replaced, the value the control held
	 * once written, the value it held when the last writing call ended, and the `rev` the call
	 * returned for it.
	 */
	remembered?: { value: ControlValue; written: ControlValue; left: ControlValue; rev: string };
}

/** Internal options for registering a DOM-bound control. */
export interface RegisterBoundOptions {
	isConnected?: () => boolean;
	onDisconnect?: () => void;
}

function copyActor(actor: ControlActor): ControlActor {
	const copy: ControlActor = { kind: actor.kind };
	if (actor.id !== undefined) copy.id = actor.id;
	if (actor.label !== undefined) copy.label = actor.label;
	if (actor.onBehalfOf !== undefined) copy.onBehalfOf = actor.onBehalfOf;
	return copy;
}

function copyNotice(notice: ControlChangeNotice): ControlChangeNotice {
	return {
		id: notice.id,
		value: copyValue(notice.value),
		previous: copyValue(notice.previous),
		rev: notice.rev,
		...(notice.actor !== undefined ? { actor: copyActor(notice.actor) } : {}),
		source: notice.source,
	};
}

/** What a registry holds for each control at one moment, to put back after a call is written back. */
export type ControlSnapshot = Array<
	Pick<BoundControl, 'rev' | 'copy' | 'remembered'> & { control: BoundControl }
>;

/** The 16 hexadecimal digits of 8 random bytes. */
function randomToken(): string {
	const bytes = new Uint8Array(8);
	globalThis.crypto.getRandomValues(bytes);
	return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** What the commands reach a registry through; not part of the package's surface. */
export class ControlStore {
	private readonly bound = new Map<string, BoundControl>();
	private readonly listeners = new Set<ControlChangeListener>();
	private readonly token: () => string;
	private issued = 0;
	private commandDepth = 0;
	screen: ControlScreen = {};

	constructor(options: ControlRegistryOptions) {
		this.token = options.token ?? randomToken;
	}

	/** A `rev` no other in this registry has had: a counter joined to a token. */
	private issue(): string {
		this.issued += 1;
		return `${this.issued.toString(36)}-${this.token()}`;
	}

	private prune(control: BoundControl): boolean {
		if (control.isConnected === undefined || control.isConnected()) return true;
		if (this.bound.get(control.id) === control) {
			this.bound.delete(control.id);
		}
		control.onDisconnect?.();
		return false;
	}

	register(id: string, handler: ControlHandler, options?: RegisterBoundOptions): BoundControl {
		if (id === '') throw new Error('A control needs an id that is not empty');
		const existing = this.bound.get(id);
		if (existing !== undefined && this.prune(existing)) {
			throw new Error(`A control is already registered as "${id}"`);
		}
		const control: BoundControl = {
			id,
			handler,
			...(options?.isConnected !== undefined ? { isConnected: options.isConnected } : {}),
			...(options?.onDisconnect !== undefined ? { onDisconnect: options.onDisconnect } : {}),
		};
		this.bound.set(id, control);
		return control;
	}

	unregister(id: string, only?: BoundControl): void {
		if (only !== undefined && this.bound.get(id) !== only) return;
		this.bound.delete(id);
	}

	get(id: string): BoundControl | undefined {
		const control = this.bound.get(id);
		if (control === undefined) return undefined;
		return this.prune(control) ? control : undefined;
	}

	/** The controls, in the order they were registered. Disconnected DOM controls are unbound first. */
	all(): BoundControl[] {
		const live: BoundControl[] = [];
		for (const control of [...this.bound.values()]) {
			if (this.prune(control)) live.push(control);
		}
		return live;
	}

	beginCommand(): void {
		this.commandDepth += 1;
	}

	endCommand(): void {
		this.commandDepth = Math.max(0, this.commandDepth - 1);
	}

	onChange(listener: ControlChangeListener): () => void {
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	}

	/** Deliver a copied notice to every listener. Secrets must never be passed here. */
	emit(notice: ControlChangeNotice): void {
		for (const listener of [...this.listeners]) {
			try {
				listener(copyNotice(notice));
			} catch (thrown) {
				console.error('[afd-view-state] control onChange listener failed:', thrown);
			}
		}
	}

	/**
	 * Observe a control after a direct change outside a command (such as a person typing) and
	 * emit a change notice when its value changed and neither before nor after is a secret.
	 * Ignored while `control-set` or `control-restore` is running so cascading writes never
	 * emit premature or misattributed notices.
	 */
	notify(id: string, actor?: ControlActor): void {
		if (this.commandDepth > 0) return;
		const control = this.get(id);
		if (control === undefined) return;
		this.notifyBound(control, actor);
	}

	/**
	 * Identity-checked variant of `notify` for DOM binders: ignores events from an element whose
	 * binding is no longer the control currently registered under its id.
	 */
	notifyControl(control: BoundControl, actor?: ControlActor): void {
		if (this.commandDepth > 0) return;
		if (this.get(control.id) !== control) return;
		this.notifyBound(control, actor);
	}

	private notifyBound(control: BoundControl, actor?: ControlActor): void {
		const previous = control.copy;
		const next = this.observe(control, true);
		if (next.secret || previous?.secret) return;
		if (previous === undefined || sameValue(previous.value, next.value)) return;
		this.emit({
			id: control.id,
			value: next.value,
			previous: previous.value,
			rev: control.rev as string,
			...(actor !== undefined ? { actor } : {}),
			source: 'control',
		});
	}

	/**
	 * Read the control's handler again and compare the state with the copy. If anything
	 * differs, the control gets a new `rev`. A secret has no `rev`: issuing one would let a
	 * caller count, from the revs it is given for other controls, how often the secret changed.
	 *
	 * @param outside - Whether this is a command's first look at the control. What it holds then
	 *   was put there outside any writing call: if that is not what the last one left, a person
	 *   or the application changed it, and what was remembered for a restore is dropped.
	 * @returns The registry's own copy of the state: copy what leaves the registry.
	 * @throws ControlReadError when the handler's `read` throws, or returns what is not a state
	 */
	observe(control: BoundControl, outside = false): ControlState {
		let state: ControlState;
		try {
			state = normalizeState(control.handler.read());
		} catch (thrown) {
			throw new ControlReadError(control.id, thrownMessage(thrown));
		}
		const { copy } = control;
		const changed = copy === undefined || !sameState(copy, state);
		if (changed) control.copy = state;
		const { remembered } = control;
		if (outside && remembered !== undefined && !holdsValue(state, remembered.left)) {
			control.remembered = undefined;
		}
		if (state.secret) control.rev = undefined;
		else if (changed || control.rev === undefined) control.rev = this.issue();
		return control.copy as ControlState;
	}

	/** Observe every registered control, in order. */
	observeAll(outside = false): void {
		for (const control of this.all()) this.observe(control, outside);
	}

	/**
	 * A writing call has ended: what each control holds now is what the call left, so a change
	 * the call itself made is never taken for one made outside it.
	 */
	settle(): void {
		for (const control of this.all()) {
			const { remembered, copy } = control;
			if (remembered !== undefined && copy !== undefined) {
				control.remembered = { ...remembered, left: copyValue(copy.value) };
			}
		}
	}

	/** Each registered control's `rev`, as the last observation left it. */
	revs(): Map<string, string | undefined> {
		return new Map(this.all().map((control) => [control.id, control.rev]));
	}

	/** What the registry holds for each registered control now. */
	snapshot(): ControlSnapshot {
		return this.all().map((control) => ({
			control,
			rev: control.rev,
			copy: control.copy,
			remembered: control.remembered,
		}));
	}

	/**
	 * Put back what a snapshot held, after a call that wrote has been written back: the screen
	 * is as it was, so each control keeps the `rev` it had and what was remembered for it.
	 */
	reinstate(snapshot: ControlSnapshot): void {
		for (const { control, rev, copy, remembered } of snapshot) {
			control.rev = rev;
			control.copy = copy;
			control.remembered = remembered;
		}
	}
}

const stores = new WeakMap<ControlRegistry, ControlStore>();

/**
 * The controls an application binds on one screen. Each has a handler that reads and writes
 * it, and a `rev` the registry issues for the control as it now is: a write must send it back,
 * so an agent never replaces what a person typed without having read it.
 *
 * The registry persists nothing. Make the commands with `createControlCommands` from
 * `@lushly-dev/afd-view-state/controls/commands`.
 *
 * @example
 * ```ts
 * const registry = new ControlRegistry();
 * registry.setScreen({ name: 'Book a workshop seat', command: 'workshop-book' });
 * const unregister = registry.register('attendee-name', handler);
 * ```
 */
export class ControlRegistry {
	constructor(options: ControlRegistryOptions = {}) {
		stores.set(this, new ControlStore(options));
	}

	/** Name the screen and the command its form is for, replacing what was set before. */
	setScreen(screen: ControlScreen): void {
		const next: ControlScreen = {};
		if (screen.name !== undefined) next.name = screen.name;
		if (screen.command !== undefined) next.command = screen.command;
		controlStore(this).screen = next;
	}

	/**
	 * Bind a control. Ids are listed in the order they were registered.
	 *
	 * @returns A function that unregisters this handler, and does nothing once the id has been
	 *   registered again.
	 * @throws Error for an id that is empty or already registered
	 */
	register(id: string, handler: ControlHandler): () => void {
		const store = controlStore(this);
		const control = store.register(id, handler);
		return () => store.unregister(id, control);
	}

	/** Unbind a control. Does nothing for an id that is not registered. */
	unregister(id: string): void {
		controlStore(this).unregister(id);
	}

	/** Whether a control is registered under `id`. */
	has(id: string): boolean {
		return controlStore(this).get(id) !== undefined;
	}

	/**
	 * Listen for every value change on non-secret controls, carrying the caller's `actor`,
	 * the new `rev`, and whether the change came from `control-set`, `control-restore`, or a
	 * direct change on the control.
	 *
	 * @returns A function that removes this listener.
	 */
	onChange(listener: ControlChangeListener): () => void {
		return controlStore(this).onChange(listener);
	}

	/**
	 * Report that a control changed outside `control-set` or `control-restore` (for example,
	 * a person editing a hand-registered control). Observes the control, issues a new `rev`
	 * when it changed, drops any remembered fill, and notifies `onChange` listeners for
	 * non-secret value changes.
	 */
	notify(id: string, actor: ControlActor = { kind: 'human' }): void {
		controlStore(this).notify(id, actor);
	}
}

/** The store behind a registry, for the commands. */
export function controlStore(registry: ControlRegistry): ControlStore {
	const store = stores.get(registry);
	if (!store) throw new TypeError('Not a ControlRegistry');
	return store;
}
