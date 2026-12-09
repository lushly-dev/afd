import type { GuideComponent, GuideStateEntry } from './guide-schema.js';
import type { ComponentSchema } from './plugin.js';
import type {
	ContractFinding,
	StateEventRecord,
	StateRecord,
	StateWatch,
	StateWindowRecord,
} from './types.js';

/**
 * The component state contract: a component's declared state is settable from script, announced
 * once when a person changes it, and quiet when a script does (or, for an overlay's lifecycle
 * entry, echoed once). Checked on the `state` channel a play's `person()` and `script()` record.
 * See `docs/features/active/controls/state-contract.spec.md`, sections 2 to 4.
 */
export const STATE_RULES = 'component-state@1';

/** A tag with a public property or event of these names declares `state` or `stateless`. */
export const STATE_PROPERTY_NAMES = ['value', 'checked', 'open', 'expanded', 'selected', 'files'];
export const STATE_EVENT_NAMES = ['change', 'input', 'open-change', 'expanded-change'];

export type StateCode =
	| 'MISSING_STATE_DECLARATION'
	| 'MISSING_PERSON_EVIDENCE'
	| 'MISSING_SCRIPT_EVIDENCE'
	| 'STATE_NOT_APPLIED'
	| 'STATE_NOT_ANNOUNCED'
	| 'STATE_ANNOUNCED_TWICE'
	| 'STATE_DETAIL_MISMATCH'
	| 'STATE_ANNOUNCED_UNCHANGED'
	| 'STATE_WRITE_NOT_QUIET';

export const STATE_SUGGESTIONS: Record<StateCode, string> = {
	MISSING_STATE_DECLARATION:
		"Declare the component's state in its guide file (`state`), or say why it has none (`stateless`).",
	MISSING_PERSON_EVIDENCE:
		"In a play, change the property as a person would inside `person(element, '<property>', act)`.",
	MISSING_SCRIPT_EVIDENCE:
		"In a play, assign a new value with `script(element, '<property>', value)`, then assert what is shown with `claim(element, 'state:<property>', …, check)`.",
	STATE_NOT_APPLIED:
		'Make assigning the property read back as assigned and change what is shown, and, for a control, the value it submits.',
	STATE_NOT_ANNOUNCED:
		"Emit the declared event from the host when a person changes the property, or, for a lifecycle entry, once when a script's write changes it.",
	STATE_ANNOUNCED_TWICE:
		'Emit the declared event once per action, with at most one of the other native pair under `also`; stop or reshape any other event that leaves the host with the property in its detail.',
	STATE_DETAIL_MISMATCH:
		"Put the new state in the event's `detail` under the property's name, equal to what the property reads; for a lifecycle entry, add a `reason` from its `reasons` to every change but a script's write.",
	STATE_ANNOUNCED_UNCHANGED:
		'Emit nothing when an action leaves the property as it was, as a native control does.',
	STATE_WRITE_NOT_QUIET:
		"Emit nothing from the host when a script assigns the property; a lifecycle entry emits only its one echo. Announce a person's change from the person's path, not the property's change callback.",
};

/**
 * The names of a schema's public properties: its properties less the manifest's protected fields,
 * which the schema keeps for other channels but no page script can set.
 */
export function publicProperties(
	schema: ComponentSchema,
	protectedFields: readonly string[] = []
): string[] {
	return schema.properties
		.map((item) => item.name)
		.filter((name) => !protectedFields.includes(name));
}

/** Whether the manifest gives a tag a public property or event that asks it to declare its state. */
export function needsStateDeclaration(
	schema: ComponentSchema,
	protectedFields: readonly string[] = []
): boolean {
	return (
		publicProperties(schema, protectedFields).some((name) => STATE_PROPERTY_NAMES.includes(name)) ||
		schema.events.some((item) => STATE_EVENT_NAMES.includes(item.name))
	);
}

/**
 * What a page records for a tag's declared state: the watched event types, its declared properties
 * and its controls. `events` is every event the manifest lists on any tag, since a child's (a
 * segment's `select-request`) can leak out of the host and announce the property a second time.
 */
export function stateWatch(
	schema: ComponentSchema,
	entries: readonly GuideStateEntry[],
	events: readonly string[] = schema.events.map((item) => item.name)
): StateWatch {
	const watched = new Set<string>([...events, 'input', 'change']);
	for (const entry of entries) {
		watched.add(entry.event);
		for (const event of entry.also ?? []) watched.add(event);
	}
	return {
		watched: [...watched].sort(),
		properties: entries.map((entry) => entry.property),
		controls: entries.filter((entry) => entry.binds === 'control').map((entry) => entry.property),
	};
}

/**
 * Structural equality of two serialized values, keys in any order. The recorder gives `undefined`
 * as `{ $undefined: true }` (`describe()` in `browser/plugins.ts`), so it never equals a string,
 * the text `[undefined]` included, and a key holding it is still a present key (#4359).
 */
function same(left: unknown, right: unknown): boolean {
	if (Object.is(left, right)) return true;
	if (typeof left !== 'object' || typeof right !== 'object' || left === null || right === null)
		return false;
	if (Array.isArray(left) !== Array.isArray(right)) return false;
	if (Array.isArray(left) && Array.isArray(right))
		return left.length === right.length && left.every((item, index) => same(item, right[index]));
	const leftKeys = Object.keys(left);
	const rightKeys = Object.keys(right);
	return (
		leftKeys.length === rightKeys.length &&
		leftKeys.every(
			(key) =>
				Object.hasOwn(right, key) &&
				same((left as Record<string, unknown>)[key], (right as Record<string, unknown>)[key])
		)
	);
}

const detailOf = (event: StateEventRecord): Record<string, unknown> | undefined =>
	event.detail !== null && typeof event.detail === 'object' && !Array.isArray(event.detail)
		? (event.detail as Record<string, unknown>)
		: undefined;

/** An event announces a property when it is `input` or `change`, or its detail holds the property. */
const announces = (event: StateEventRecord, property: string) =>
	event.type === 'input' ||
	event.type === 'change' ||
	Object.hasOwn(detailOf(event) ?? {}, property);

/** One story's play, as the `state` channel recorded it. */
export interface StateCase {
	story: string;
	records: readonly StateRecord[];
}

type Finding = Omit<ContractFinding, 'severity' | 'suggestion'> & { code: StateCode };

/**
 * The `component-state@1` findings for one component, from its own story file's plays. Each
 * code is reported once per property, naming the first story that showed it.
 */
export function checkComponentState(
	schema: ComponentSchema,
	guide: GuideComponent | undefined,
	cases: readonly StateCase[],
	where: { file?: string },
	protectedFields: readonly string[] = []
): Finding[] {
	const component = schema.tag;
	if (!guide?.state && guide?.stateless === undefined) {
		if (!needsStateDeclaration(schema, protectedFields)) return [];
		return [
			{
				code: 'MISSING_STATE_DECLARATION',
				message: `<${component}> has a state property or event and its guide declares neither state nor stateless.`,
				component,
				...where,
			},
		];
	}
	const findings: Finding[] = [];
	for (const entry of guide.state ?? []) {
		// The tag's other entries, whose announcements are theirs to check, not this one's.
		const others = (guide.state ?? []).filter((item) => item !== entry);
		findings.push(...checkEntry(component, entry, others, cases, where));
	}
	return findings;
}

function checkEntry(
	component: string,
	entry: GuideStateEntry,
	others: readonly GuideStateEntry[],
	cases: readonly StateCase[],
	where: { file?: string }
): Finding[] {
	const { property, event } = entry;
	/**
	 * Another entry's announcement: of a type that entry declares, with a detail that names its
	 * property and not this one. An event that names neither, such as a native `input` with no
	 * detail, stays this one's to answer for.
	 */
	const theirs = (item: StateEventRecord) => {
		const detail = detailOf(item) ?? {};
		return (
			!Object.hasOwn(detail, property) &&
			others.some(
				(other) =>
					(other.event === item.type ||
						(other.also ?? []).includes(item.type as 'input' | 'change')) &&
					Object.hasOwn(detail, other.property)
			)
		);
	};
	const also = entry.also ?? [];
	const lifecycle = entry.binds === 'view' && entry.lifecycle === true;
	const reasons = entry.binds === 'view' ? (entry.reasons ?? []) : [];
	/** A field that announces each edit on `input` and commits on `change`, as a native text input. */
	const commits = [event, ...also].includes('input') && [event, ...also].includes('change');
	const found = new Map<StateCode, Finding>();
	const flag = (code: StateCode, story: string, message: string) => {
		if (!found.has(code)) found.set(code, { code, message, component, property, story, ...where });
	};
	const name = `<${component}>'s ${property}`;
	let personChanged = false;
	let scriptChanged = false;
	let scriptClaimed = false;

	/** The declared event more than once, an `also` event more than once, or another announcing. */
	const twice = (window: StateWindowRecord) => {
		const count = (type: string) => window.events.filter((item) => item.type === type).length;
		const extra = window.events.filter(
			(item) =>
				item.type !== event &&
				!also.includes(item.type as 'input' | 'change') &&
				announces(item, property)
		);
		return count(event) > 1 || also.some((type) => count(type) > 1) || extra.length > 0
			? [
					...(count(event) > 1 ? [`'${event}' ${count(event)} times`] : []),
					...also.filter((type) => count(type) > 1).map((type) => `'${type}' ${count(type)} times`),
					...extra.map((item) => `'${item.type}'`),
				]
			: [];
	};
	/** The declared and `also` events whose detail lacks the property or holds another value. */
	const mismatched = (window: StateWindowRecord) =>
		window.events.some((item) => {
			if (item.type !== event && !also.includes(item.type as 'input' | 'change')) return false;
			const detail = detailOf(item);
			return !detail || !Object.hasOwn(detail, property) || !same(detail[property], window.after);
		});

	for (const { story, records } of cases) {
		const pendingClaim = new Set<number>();
		/** Per element: an `input` announced since the last `change`, so a commit `change` may follow. */
		const pendingInput = new Set<number>();
		for (const recorded of records) {
			if (recorded.tag !== component) continue;
			// Another property's person window holds this one too when the same action changed it.
			const sibling =
				recorded.kind === 'person' && recorded.property !== property
					? recorded.siblings?.[property]
					: undefined;
			if (sibling && same(sibling.before, sibling.after)) {
				// An action that left it as it was can still commit its edits, as a range's commit does.
				if (
					recorded.kind === 'person' &&
					recorded.events.some(
						(item) => item.type === 'change' && Object.hasOwn(detailOf(item) ?? {}, property)
					)
				)
					pendingInput.delete(recorded.element);
				continue;
			}
			if (!sibling && recorded.property !== property) continue;
			const whole: StateRecord = sibling
				? {
						...(recorded as StateWindowRecord),
						property,
						before: sibling.before,
						after: sibling.after,
					}
				: recorded;
			if (whole.kind === 'claim') {
				if (whole.checked && pendingClaim.has(whole.element)) scriptClaimed = true;
				continue;
			}
			const changed = !same(whole.before, whole.after);
			// A person's window as this property's: what another entry announced is that entry's to
			// check, except that an event of this one's type is held to its detail when this one changed.
			// A script's write is quiet whatever it emits.
			const record: StateWindowRecord =
				whole.kind === 'person'
					? { ...whole, events: whole.events.filter((item) => !theirs(item)) }
					: whole;
			const announcing = record.events.filter(
				(item) =>
					item.type === event ||
					also.includes(item.type as 'input' | 'change') ||
					announces(item, property)
			);
			const declared = record.events.filter((item) => item.type === event);
			/** Every event of this one's type, another entry's included. */
			const typed = whole.events.filter((item) => item.type === event);
			if (record.kind === 'person') {
				// A claim counts for the `script` window just before it, not one a person's action followed.
				pendingClaim.delete(record.element);
				if (changed) personChanged = true;
				if (changed && !typed.length)
					flag(
						'STATE_NOT_ANNOUNCED',
						story,
						`A person changed ${name} and '${event}' did not come from the host.`
					);
				const extra = twice(record);
				if (extra.length)
					flag(
						'STATE_ANNOUNCED_TWICE',
						story,
						`One person's action on ${name} emitted ${extra.join(', ')}.`
					);
				if (mismatched(changed ? whole : record))
					flag(
						'STATE_DETAIL_MISMATCH',
						story,
						`An event announcing a person's change of ${name} does not hold ${property} as it reads after.`
					);
				else if (
					declared[0] &&
					record.events.some(
						(item) =>
							also.includes(item.type as 'input' | 'change') &&
							!same(item.detail, declared[0]?.detail)
					)
				)
					flag(
						'STATE_DETAIL_MISMATCH',
						story,
						`For one person's action on ${name}, the ${also.map((type) => `'${type}'`).join(', ')} detail differs from '${event}''s; the pair carries one detail.`
					);
				else if (
					lifecycle &&
					declared.some((item) => {
						const reason = detailOf(item)?.reason;
						return typeof reason !== 'string' || !reasons.includes(reason);
					})
				)
					flag(
						'STATE_DETAIL_MISMATCH',
						story,
						`'${event}' for a person's change of ${name} has no reason from ${JSON.stringify(reasons)}.`
					);
				if (!changed) {
					const allowed = (item: StateEventRecord) =>
						commits && item.type === 'change' && pendingInput.has(record.element);
					const disallowed = announcing.find((item) => !allowed(item));
					if (disallowed)
						flag(
							'STATE_ANNOUNCED_UNCHANGED',
							story,
							`A person's action left ${name} as it was and emitted '${disallowed.type}'.`
						);
				}
				// An edit announced on `input` alone waits for its commit; a `change` commits it.
				if (announcing.some((item) => item.type === 'change')) pendingInput.delete(record.element);
				else if (changed && announcing.some((item) => item.type === 'input'))
					pendingInput.add(record.element);
				continue;
			}
			// A script's write.
			if (changed) {
				scriptChanged = true;
				pendingClaim.add(record.element);
				// A script's value is not a person's edit, so no commit follows it.
				pendingInput.delete(record.element);
			} else pendingClaim.delete(record.element);
			if (!same(record.after, record.assigned))
				flag(
					'STATE_NOT_APPLIED',
					story,
					`Assigning ${JSON.stringify(record.assigned)} to ${name} read back ${JSON.stringify(record.after)}.`
				);
			else if (
				changed &&
				entry.binds === 'control' &&
				record.form &&
				same(record.form.before, record.form.after)
			)
				flag(
					'STATE_NOT_APPLIED',
					story,
					`Assigning ${name} left the entries it gives its form as they were.`
				);
			if (!lifecycle) {
				if (record.events.length)
					flag(
						'STATE_WRITE_NOT_QUIET',
						story,
						`Assigning ${name} from script emitted ${record.events.map((item) => `'${item.type}'`).join(', ')}.`
					);
				continue;
			}
			const others = record.events.filter((item) => item.type !== event);
			if (others.length)
				flag(
					'STATE_WRITE_NOT_QUIET',
					story,
					`Assigning ${name} from script emitted ${others.map((item) => `'${item.type}'`).join(', ')} beside its echo.`
				);
			if (changed && !declared.length)
				flag(
					'STATE_NOT_ANNOUNCED',
					story,
					`A script's write changed ${name} and no '${event}' echoed it.`
				);
			const extra = twice(record);
			if (extra.length)
				flag(
					'STATE_ANNOUNCED_TWICE',
					story,
					`A script's write of ${name} emitted ${extra.join(', ')}.`
				);
			if (mismatched(record))
				flag(
					'STATE_DETAIL_MISMATCH',
					story,
					`The echo of a script's write of ${name} does not hold ${property} as it reads after.`
				);
			else if (declared.some((item) => Object.hasOwn(detailOf(item) ?? {}, 'reason')))
				flag(
					'STATE_DETAIL_MISMATCH',
					story,
					`The echo of a script's write of ${name} carries a reason, which marks a change other than a script's.`
				);
			if (!changed && announcing.length)
				flag(
					'STATE_ANNOUNCED_UNCHANGED',
					story,
					`A script's write left ${name} as it was and emitted '${announcing[0]?.type}'.`
				);
		}
	}
	const missing: Finding[] = [];
	if (!personChanged)
		missing.push({
			code: 'MISSING_PERSON_EVIDENCE',
			message: `No play changed ${name} inside person().`,
			component,
			property,
			...where,
		});
	if (!scriptChanged || !scriptClaimed)
		missing.push({
			code: 'MISSING_SCRIPT_EVIDENCE',
			message: scriptChanged
				? `No play linked an assertion with claim(element, 'state:${property}', …, check) after a script() that changed ${name}.`
				: `No play changed ${name} inside script().`,
			component,
			property,
			...where,
		});
	return [...missing, ...found.values()];
}
