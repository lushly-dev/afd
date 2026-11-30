/**
 * Checks TypeScript's one canonical JSON against `spec/vectors/canonical-json.json`
 * (`spec/approvals.md`, "Approvals", rule 3): the JSON inputs every language encodes, and the host
 * values (dates, `toJSON` and its key, sparse arrays, `undefined`, bigints, non-finite numbers,
 * cycles, class instances) built as the file's `hostKinds` says.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { canonicalJson } from './canonical-json.js';

interface Case {
	name: string;
	input: unknown;
	canonical?: string;
	refused?: true;
}

interface Vectors {
	hostKinds: Record<string, string>;
	unrepresentable: Record<string, Record<string, string>>;
	encodes: Case[];
	hostValues: Case[];
}

const vectors: Vectors = JSON.parse(
	readFileSync(new URL('../../../spec/vectors/canonical-json.json', import.meta.url), 'utf8')
);

class Point {
	x = 1;
}

/** The language value an input stands for: each `$host` object built as `hostKinds` says. */
function build(input: unknown, shared = new Map<string, object>()): unknown {
	if (Array.isArray(input)) return input.map((item) => build(item, shared));
	if (input === null || typeof input !== 'object') return input;
	const record = input as Record<string, unknown>;
	const built = (value: unknown) => build(value, shared);
	switch (record.$host) {
		case undefined:
			return Object.fromEntries(Object.entries(record).map(([key, value]) => [key, built(value)]));
		case 'date':
			return new Date(record.iso as string);
		case 'toJSON': {
			const returns = built(record.returns);
			return { hidden: 'never read', toJSON: () => returns };
		}
		case 'keyedToJSON':
			return { toJSON: (key: string) => key };
		case 'sparseArray': {
			const sparse: unknown[] = new Array(record.length as number);
			for (const [index, item] of Object.entries(record.items as Record<string, unknown>)) {
				sparse[Number(index)] = built(item);
			}
			return sparse;
		}
		case 'undefined':
			return undefined;
		case 'bigint':
		case 'integer':
			return BigInt(record.decimal as string);
		case 'nonFinite':
			return Number(record.value);
		case 'cycle': {
			const cyclic: Record<string, unknown> = {};
			cyclic.self = cyclic;
			return cyclic;
		}
		case 'shared': {
			const id = record.id as string;
			let object = shared.get(id);
			if (!object) {
				object = built(record.value) as object;
				shared.set(id, object);
			}
			return object;
		}
		case 'instance':
			return new Point();
		case 'nullPrototype':
			return Object.assign(Object.create(null), built(record.value));
		default:
			throw new Error(`Unknown host kind ${String(record.$host)}`);
	}
}

function hostKinds(input: unknown, found = new Set<string>()): Set<string> {
	if (Array.isArray(input)) for (const item of input) hostKinds(item, found);
	else if (input !== null && typeof input === 'object') {
		const record = input as Record<string, unknown>;
		if (typeof record.$host === 'string') found.add(record.$host);
		for (const value of Object.values(record)) hostKinds(value, found);
	}
	return found;
}

describe('canonical JSON vectors', () => {
	it('represents every host kind, and every case uses only declared kinds', () => {
		expect(vectors.unrepresentable.typescript).toEqual({});
		for (const language of Object.values(vectors.unrepresentable)) {
			for (const kind of Object.keys(language)) expect(vectors.hostKinds).toHaveProperty(kind);
		}
		const used = new Set(vectors.hostValues.flatMap((entry) => [...hostKinds(entry.input)]));
		expect([...used].sort()).toEqual(Object.keys(vectors.hostKinds).sort());
		for (const entry of vectors.encodes) expect(hostKinds(entry.input).size).toBe(0);
	});

	for (const entry of [...vectors.encodes, ...vectors.hostValues]) {
		it(entry.name, () => {
			const value = build(entry.input);
			if (entry.refused) expect(() => canonicalJson(value)).toThrow(TypeError);
			else expect(canonicalJson(value)).toBe(entry.canonical);
		});
	}
});
