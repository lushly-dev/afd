import type { A11yExpectation, FocusExpectation, LayoutExpectation } from './pattern-types.js';
import type { StateRecord } from './state-types.js';

/** A declared event, on a declared target or, with none, anywhere its listener can see. */
export interface EventDeclaration {
	type: string;
	target?: string;
}
export interface EventExpectation {
	event: string;
	target?: string;
	/** The step whose start begins the interval, so an earlier event cannot satisfy this. */
	since: string;
	/** How long to wait for it, within the render's deadline. Defaults to 1,000 ms. */
	timeoutMs?: number;
	/** It must not happen: the wait runs out, and the event was not seen. */
	absent?: boolean;
	/** The step's id, which a run records. */
	id?: string;
}
/** A live property or an attribute of a declared target. Give one of the two. */
export interface StateExpectation {
	target: string;
	state: { property?: string; attribute?: string; equals: string | number | boolean | null };
	timeoutMs?: number;
	id?: string;
}
/** An entry in the real `FormData` of the target's form; a `null` value means no such entry. */
export interface FormExpectation {
	target: string;
	form: { name: string; value: string | null };
	timeoutMs?: number;
	id?: string;
}
/** What the target's own `checkValidity()` answers. */
export interface ValidityExpectation {
	target: string;
	validity: { valid: boolean };
	timeoutMs?: number;
	id?: string;
}
export type Expectation =
	| EventExpectation
	| StateExpectation
	| FormExpectation
	| ValidityExpectation
	| (A11yExpectation & { id?: string })
	| (FocusExpectation & { id?: string })
	| (LayoutExpectation & { id?: string });
/**
 * A specimen's claim that named expectations prove an obligation, on a declared target at a
 * checkpoint. Coverage checks it against the run: a claim asserts nothing it does not show.
 */
export interface CoverageClaim {
	target: string;
	/** As a coverage report names it, such as `property:disabled=true` or `form:validity`. */
	obligation: string;
	checkpoint: string;
	/** Ids of `expect` steps at or before the checkpoint. */
	expectations: string[];
}
/** An expectation that ran and held, or a play's report of one. */
export interface ExpectationRecord {
	id: string;
	kind: 'event' | 'state' | 'form' | 'validity' | 'a11y' | 'focus' | 'layout' | 'play';
	target: string | null;
	event?: string;
	/** `true` when an event expectation checked that the event did not fire. */
	absent?: boolean;
	/** What it found: the property, form entry or validity. */
	detail?: unknown;
}
export interface ClaimRecord {
	target: string;
	/** The target's reference in this capture; `null` when it never resolved. */
	ref: string | null;
	obligation: string;
	checkpoint: string;
	expectations: string[];
	source: 'declared' | 'play';
	/** A play's `guide:` claim only: whether it gave the check that `claim()` ran. */
	checked?: boolean;
}
export interface EvidenceChannel {
	expectations: ExpectationRecord[];
	claims: ClaimRecord[];
	/** Commands the scenario ran, by name. */
	commands: string[];
	/** In a coverage or contract run: tags in a form that `new FormData(form)` read, a play's included. */
	formData: string[];
	/** In such a run: tags whose validity something checked, with their shadow hosts. */
	validity: string[];
	/** In such a run: `tag:attribute` for each attribute set on a watched tag. */
	attributesSet: string[];
	/** In such a run: the play's `person` and `script` windows and `state:` claims, in order. */
	state?: StateRecord[];
}
export interface EventRecord {
	type: string;
	/** The declared target it was on; `null` when none was declared or known yet. */
	target: string | null;
	/** The named step whose interval it fell in; `null` for mount or an unnamed step. */
	step: string | null;
	composed: boolean;
	bubbles: boolean;
	trusted: boolean;
	/** A `CustomEvent`'s `detail`, with functions and nodes described rather than serialized. */
	detail: unknown;
}
