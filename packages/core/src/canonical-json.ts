/**
 * @fileoverview TypeScript's one canonical JSON (`spec/approvals.md`, "Approvals", rule 3).
 * Everything that digests or binds a value uses it: approval tokens and the approval display
 * rules, the human relay's input digest, the principal binding, confirmation bindings,
 * idempotency scopes, and the journal's context digest and context cap. The output-budget
 * measurement uses `JSON.stringify`, since key order does not change a byte length. One
 * encoding means a fix or a new value type is made once, and no two of them can disagree about
 * what a value is.
 * `spec/vectors/canonical-json.json` pins it, and all four languages load it.
 *
 * Internal: published as `@lushly-dev/afd-core/internal/canonical-json` for AFD's own packages.
 */

/**
 * Stable JSON for digesting, binding or measuring a value: object keys sorted at every depth,
 * otherwise the `JSON.stringify` rules (`toJSON` is called once, with the member's key as
 * `JSON.stringify` passes it, so a `Date` is its ISO string; `undefined` members are dropped,
 * and `undefined` or a hole in an array is `null`).
 *
 * It fails closed rather than collide: only plain objects, arrays, strings, finite numbers,
 * booleans, `null` and values with `toJSON` are accepted. A `bigint`, a non-finite number, a
 * cycle, or an object of any other kind (`Map`, `Set`, `RegExp`, typed arrays, class
 * instances) throws, so a call whose validated input holds one cannot be approved, and a
 * caller that must not fail (the journal) treats the value as having no canonical form.
 *
 * @throws TypeError for a value it cannot encode without ambiguity
 */
export function canonicalJson(value: unknown): string {
	const ancestors = new Set<object>();

	function encode(raw: unknown, key: string): string | undefined {
		let value = raw;
		if (value !== null && typeof value === 'object' && 'toJSON' in value) {
			const toJSON = (value as { toJSON: unknown }).toJSON;
			if (typeof toJSON === 'function') value = toJSON.call(value, key);
		}
		switch (typeof value) {
			case 'string':
			case 'boolean':
				return JSON.stringify(value);
			case 'number':
				if (!Number.isFinite(value)) {
					throw refused('a non-finite number');
				}
				return JSON.stringify(value);
			case 'bigint':
				throw refused('a bigint');
			case 'undefined':
			case 'function':
			case 'symbol':
				return undefined;
		}
		if (value === null) return 'null';

		const object = value as object;
		if (ancestors.has(object)) throw refused('a cyclic value');
		ancestors.add(object);
		try {
			if (Array.isArray(object)) {
				// Every index, as JSON.stringify visits them: `map` would skip a hole.
				const items: string[] = [];
				for (let index = 0; index < object.length; index++) {
					items.push(encode(object[index], String(index)) ?? 'null');
				}
				return `[${items.join(',')}]`;
			}
			const prototype = Object.getPrototypeOf(object);
			if (prototype !== Object.prototype && prototype !== null) {
				const kind = object.constructor?.name ?? 'object';
				throw refused(`a ${kind}: use plain JSON`);
			}
			const members: string[] = [];
			for (const name of Object.keys(object).sort()) {
				const member = encode((object as Record<string, unknown>)[name], name);
				if (member !== undefined) members.push(`${JSON.stringify(name)}:${member}`);
			}
			return `{${members.join(',')}}`;
		} finally {
			ancestors.delete(object);
		}
	}

	return encode(value, '') ?? 'null';
}

/** The error for a value canonical JSON refuses: one message shape for every refusal. */
function refused(what: string): TypeError {
	return new TypeError(`Canonical JSON cannot encode ${what}`);
}
