/** The records of a play's declared state, which `component-state@1` checks. */
/** What a page watches of one tag's declared state (`component-state@1`). */
export interface StateWatch {
	/** The event types a window records from the host: the manifest's, the declared, `input` and `change`. */
	watched: string[];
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
