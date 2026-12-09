import type { StateEventRecord, StateRecord, StateWatch, StateWindowRecord } from '../types.js';
import { describe, tagKey } from './plugins.js';
import { realDelay } from './real-timers.js';

/**
 * The `state` channel (`component-state@1`): a play's `person` and `script` windows and its
 * `state:` claims, in the order they ran. A window records each event of a watched type that a
 * listener on the host receives outside the capture phase, which is what leaves the host: an
 * event the component stops inside its shadow tree never reaches it.
 */
export interface StateRecorder {
	records: StateRecord[];
	claim(element: Element, obligation: string, checked: boolean): void;
	dispose(): void;
}

/** What Specimen's own event recorder waits for an absent event (`events.ts`). */
const QUIET_MS = 100;
/** Past this, a page that never stops emitting is recorded as it stands. */
const MAX_SETTLE_MS = 5000;
const NATIVE_PAIR = ['input', 'change'];

const frame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));

/** A value as the channel compares it: a `File` by its name, size and type. */
export function describeState(value: unknown, depth = 0): unknown {
	if (typeof File !== 'undefined' && value instanceof File)
		return { file: { name: value.name, size: value.size, type: value.type } };
	if (typeof FileList !== 'undefined' && value instanceof FileList)
		return [...value].map((item) => describeState(item, depth + 1));
	if (Array.isArray(value) && depth < 6) return value.map((item) => describeState(item, depth + 1));
	if (value instanceof Date)
		return `[date ${Number.isNaN(value.getTime()) ? 'invalid' : value.toISOString()}]`;
	if (
		value !== null &&
		typeof value === 'object' &&
		!(typeof Node !== 'undefined' && value instanceof Node) &&
		depth < 6
	) {
		const prototype = Object.getPrototypeOf(value);
		if (prototype === Object.prototype || prototype === null)
			return Object.fromEntries(
				Object.entries(value).map(([key, item]) => [tagKey(key), describeState(item, depth + 1)])
			);
	}
	return describe(value, depth);
}

/**
 * Install `globalThis.__specimenState`, which `person()` and `script()` in
 * `@lushly-dev/specimen/evidence` call. `FormDataClass` is the page's own `FormData`, taken before
 * form evidence wraps it, so a window's read of the form is not a play's.
 */
export function recordState(
	declared: Record<string, StateWatch>,
	FormDataClass: typeof FormData
): StateRecorder {
	const records: StateRecord[] = [];
	const ids = new WeakMap<Element, number>();
	let nextId = 0;
	const idOf = (element: Element) => {
		let id = ids.get(element);
		if (id === undefined) {
			id = nextId++;
			ids.set(element, id);
		}
		return id;
	};
	const watchedOf = (element: Element) => [
		...new Set([...(declared[element.localName]?.watched ?? []), ...NATIVE_PAIR]),
	];
	const read = (element: Element, property: string) =>
		describeState(Reflect.get(element, property));

	/**
	 * The form's entries, for a named, form-associated element in a form: an element may give
	 * entries under other names than its own (`setFormValue` with a `FormData`), and a window
	 * changes only its element, so a change in the form's entries is a change in the element's.
	 */
	const formEntries = (element: Element, property: string): unknown[] | undefined => {
		if (!declared[element.localName]?.controls.includes(property)) return undefined;
		if ((element.constructor as { formAssociated?: boolean }).formAssociated !== true)
			return undefined;
		const name = element.getAttribute('name');
		const form =
			(element as Element & { form?: HTMLFormElement | null }).form ?? element.closest('form');
		if (!name || !(form instanceof HTMLFormElement)) return undefined;
		return [...new FormDataClass(form)].map(([key, item]) => [key, describeState(item)]);
	};

	/** Listen on the host until the page has settled: two frames, then `QUIET_MS` with no event. */
	const watch = async (element: Element, run: () => unknown): Promise<StateEventRecord[]> => {
		const events: StateEventRecord[] = [];
		const listener = (event: Event) =>
			events.push({
				type: event.type,
				detail: event instanceof CustomEvent ? describeState(event.detail ?? null) : null,
			});
		const types = watchedOf(element);
		for (const type of types) element.addEventListener(type, listener);
		try {
			await run();
			await frame();
			await frame();
			const deadline = performance.now() + MAX_SETTLE_MS;
			for (;;) {
				const seen = events.length;
				await realDelay(QUIET_MS);
				if (events.length === seen || performance.now() >= deadline) break;
			}
		} finally {
			for (const type of types) element.removeEventListener(type, listener);
		}
		return events;
	};

	const hook = {
		async person(element: Element, property: string, act: () => unknown): Promise<void> {
			const before = read(element, property);
			// The same action can change another declared property, which the contract then checks.
			const others = (declared[element.localName]?.properties ?? []).filter(
				(name) => name !== property
			);
			const othersBefore = others.map((name) => read(element, name));
			const events = await watch(element, act);
			records.push({
				kind: 'person',
				tag: element.localName,
				element: idOf(element),
				property,
				before,
				after: read(element, property),
				...(others.length
					? {
							siblings: Object.fromEntries(
								others.map((name, index) => [
									name,
									{ before: othersBefore[index], after: read(element, name) },
								])
							),
						}
					: {}),
				events,
			} satisfies StateWindowRecord);
		},
		async script(element: Element, property: string, value: unknown): Promise<void> {
			const before = read(element, property);
			const formBefore = formEntries(element, property);
			const events = await watch(element, () => {
				Reflect.set(element, property, value);
			});
			const formAfter = formEntries(element, property);
			records.push({
				kind: 'script',
				tag: element.localName,
				element: idOf(element),
				property,
				before,
				after: read(element, property),
				assigned: describeState(value),
				events,
				...(formBefore && formAfter ? { form: { before: formBefore, after: formAfter } } : {}),
			} satisfies StateWindowRecord);
		},
	};
	const global = globalThis as { __specimenState?: typeof hook };
	global.__specimenState = hook;
	return {
		records,
		claim(element, obligation, checked) {
			records.push({
				kind: 'claim',
				tag: element.localName,
				element: idOf(element),
				property: obligation.slice('state:'.length),
				checked,
			});
		},
		dispose() {
			if (global.__specimenState === hook) delete global.__specimenState;
		},
	};
}
