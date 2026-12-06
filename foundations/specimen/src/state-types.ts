/** The records of a play's declared state, which `component-state@1` checks. */
/** What a page watches of one tag's declared state (`component-state@1`). */
export interface StateWatch {
	/**
	 * The event types a window records from the host: every event the manifest lists on any tag (a
	 * child's can leak out of the host), the declared ones, `input` and `change`.
	 */
	watched: string[];
	/** Every property the tag declares, which a `person` window reads before and after. */
	properties?: string[];
	/** The properties declared `binds: "control"`, whose form entries a `script` window reads. */
	controls: string[];
}
/** One event a `person` or `script` window recorded from the host. */
export interface StateEventRecord {
	type: string;
	/** A `CustomEvent`'s `detail`, serialized as a value is; `null` for any other event. */
	detail: unknown;
}
/**
 * A play's `person(element, property, act)` or `script(element, property, value)`: the property
 * before and after, serialized, and every watched event from the host until the page settled.
 */
export interface StateWindowRecord {
	kind: 'person' | 'script';
	tag: string;
	/** The element, numbered in the order the run first saw it. */
	element: number;
	property: string;
	before: unknown;
	after: unknown;
	/** A `script` window's assigned value. */
	assigned?: unknown;
	/**
	 * A `person` window: the tag's other declared properties before and after the same action, so
	 * that one it changed is held to the rules too (a range's `end` moved with its `start`).
	 */
	siblings?: Record<string, { before: unknown; after: unknown }>;
	events: StateEventRecord[];
	/**
	 * A `script` window on a declared control of a named, form-associated element in a form: the
	 * form's entries, as `[name, value]` pairs, before and after.
	 */
	form?: { before: unknown[]; after: unknown[] };
}
/** A play's `state:<property>` claim, in its place among the windows. */
export interface StateClaimRecord {
	kind: 'claim';
	tag: string;
	element: number;
	property: string;
	/** Whether it gave the check that `claim()` ran. */
	checked: boolean;
}
export type StateRecord = StateWindowRecord | StateClaimRecord;
