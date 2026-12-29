/**
 * @fileoverview Whether a command needs input, by its input schema's shape alone, with no validator, so the
 * kernel reads it in first paint (phase 1 specification, 4.2: a chord, a header action and the palette run
 * only a command that needs none). One predicate for the kernel and the manifest's rules, which add the
 * validator's own parse of `{}` (documents specification, 2.1: New calls a creator with `{}`).
 */

/**
 * True when `{}` cannot meet the schema's shape: a `required` property or `minProperties` above 0 at its
 * root, in any `allOf` branch, or in every branch of an `anyOf` or `oneOf`, at any depth. An app's manifest
 * holds these in a branch only beside the branch's `type`, since the kernel's validator ignores them without
 * one, and `schema-fidelity.test.ts` holds this answer to that validator's on every schema the input-schema
 * rule accepts there; a mounted server's schema meets no such rule, so this stays the cautious answer.
 */
export const needsInputShape = (schema: unknown): boolean => needsBeyond(schema);

/** Check the same branches with either no input or the route supplied by Loam. */
export function needsBeyond(schema: unknown, supplied?: 'route'): boolean {
	if (!isPlainObject(schema)) return false;
	const defs = isPlainObject(schema.$defs) ? schema.$defs : {};
	const results = new WeakMap<object, boolean | 'visiting'>();
	let cycles = 0;
	function visit(node: unknown): boolean {
		if (!isPlainObject(node)) return false;
		const cached = results.get(node);
		if (cached === 'visiting') {
			cycles++;
			return false;
		}
		if (cached !== undefined) return cached;
		const before = cycles;
		results.set(node, 'visiting');
		const { required, minProperties, allOf, anyOf, oneOf, $ref } = node;
		const needs =
			(Array.isArray(required) && required.some((name) => name !== supplied)) ||
			Number(minProperties) > (supplied ? 1 : 0) ||
			(Array.isArray(allOf) && allOf.some(visit)) ||
			[anyOf, oneOf].some(
				(branches) => Array.isArray(branches) && branches.length > 0 && branches.every(visit)
			) ||
			(typeof $ref === 'string' && visit(target($ref)));
		// A false answer that relied on an unfinished ancestor can change in a sibling branch.
		if (!needs && cycles !== before) results.delete(node);
		else results.set(node, needs);
		return needs;
	}
	// Match the local references admitted by schema-fidelity.
	function target(ref: string): unknown {
		if (ref === '#') return schema;
		if (!ref.startsWith('#/$defs/')) return undefined;
		const name = ref.slice(8).replaceAll('~1', '/').replaceAll('~0', '~');
		return Object.hasOwn(defs, name) ? defs[name] : undefined;
	}
	return visit(schema);
}

const ALLOWED_DOCUMENT_KEYS = new Set([
	'type',
	'minLength',
	'maxLength',
	'title',
	'description',
	'examples',
]);

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null && !Array.isArray(value);

/** Strip `document` from `required` at the root and in every `allOf`, `anyOf`, `oneOf` branch. */
function withoutRequiredDocument(node: unknown, seen: WeakSet<object>): unknown {
	if (!isPlainObject(node) || seen.has(node)) return node;
	seen.add(node);
	const out: Record<string, unknown> = { ...node };
	if (Array.isArray(node.required)) {
		out.required = node.required.filter((item) => item !== 'document');
	}
	for (const combinator of ['allOf', 'anyOf', 'oneOf'] as const) {
		const branches = node[combinator];
		if (Array.isArray(branches)) {
			out[combinator] = branches.map((branch) => withoutRequiredDocument(branch, seen));
		}
	}
	return out;
}

/** Check a single `properties.document` schema against the menu allowlist. */
function isValidDocumentProperty(doc: unknown): boolean {
	if (!isPlainObject(doc) || doc.type !== 'string') return false;
	for (const key of Object.keys(doc)) {
		if (!ALLOWED_DOCUMENT_KEYS.has(key)) return false;
	}
	if (
		doc.minLength !== undefined &&
		(typeof doc.minLength !== 'number' ||
			!Number.isInteger(doc.minLength) ||
			doc.minLength < 0 ||
			doc.minLength > 1)
	) {
		return false;
	}
	if (
		doc.maxLength !== undefined &&
		(typeof doc.maxLength !== 'number' || !Number.isInteger(doc.maxLength) || doc.maxLength < 128)
	) {
		return false;
	}
	return true;
}

/**
 * Walk every composition branch (`allOf`, `anyOf`, `oneOf`) and ensure any branch that constrains
 * `properties.document` also obeys the allowlist, failing closed on hidden constraints like
 * `pattern`, `format`, `enum`, `const`, `$ref`, or tighter length bounds.
 */
function branchesAllowDocument(node: unknown, seen: WeakSet<object>): boolean {
	if (!isPlainObject(node) || seen.has(node)) return true;
	seen.add(node);
	if (typeof node.$ref === 'string') return false;
	if (isPlainObject(node.properties) && Object.hasOwn(node.properties, 'document')) {
		if (!isValidDocumentProperty(node.properties.document)) return false;
	}
	for (const combinator of ['allOf', 'anyOf', 'oneOf'] as const) {
		const branches = node[combinator];
		if (!Array.isArray(branches)) continue;
		if (!branches.every((branch) => branchesAllowDocument(branch, seen))) return false;
	}
	return true;
}

/**
 * Pure shape predicate for `ui.menus` (menus specification, section 3): true when a command's input
 * schema needs input beyond `{ document: <1..128 char id> }` or fails closed on an unsupported
 * keyword on `properties.document` (at the root or in composition branches). Paired with
 * `fromJsonSchema` in `needsInputBeyondDocument` (`core-rules.ts`).
 */
export function needsInputBeyondDocumentShape(schema: unknown): boolean {
	if (typeof schema === 'string') return false;
	if (!isPlainObject(schema)) return true;
	const props = schema.properties;
	if (!isPlainObject(props) || !Object.hasOwn(props, 'document')) return true;
	if (!isValidDocumentProperty(props.document)) return true;
	if (!branchesAllowDocument(schema, new WeakSet())) return true;
	return needsInputShape(withoutRequiredDocument(schema, new WeakSet()));
}
