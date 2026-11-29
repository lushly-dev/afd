/**
 * The pack format's conformance corpus, generated from the Zod schemas in `src/pack-schema.ts`, the
 * format's one source. Zod's JSON Schema of each file kind is walked over a base pack of each
 * format version a reader still reads (`pack-conformance-bases.ts`), and every constraint it states
 * becomes cases: a value that breaks it, and, where one exists, the value at its limit. The
 * refinements Zod holds beyond the JSON Schema are hand cases, and a census of the Zod schemas
 * fails the generator when one has no case. Each case's verdict is `checkPack`'s, recorded once in
 * `fixtures/pack/conformance/cases.json`, which every reader's test reads.
 *
 * `src/pack-generated.test.ts` holds the committed corpus equal to this output;
 * `pnpm -F @lushly-dev/specimen pack:generate` rewrites it.
 */
import { Ajv2020, type ValidateFunction } from 'ajv/dist/2020.js';
import { z } from 'zod';
import {
	checkPack,
	PACK_PATTERNS,
	type PackFiles,
	packComponentSchema,
	packComponentV1Schema,
	packCopySchema,
	packLibrarySchema,
	packLibraryV1Schema,
	packPatternSchema,
	packRulesSchema,
	packRulesV1Schema,
} from '../src/pack.js';
import {
	applyConformanceEdits,
	bareProblems,
	type ConformanceEdit,
	type ConformanceProblem,
} from './pack-conformance-apply.js';
import {
	conformanceBases,
	HAND_CASES,
	REFINEMENTS,
	type ReaderDifference,
} from './pack-conformance-bases.js';

type Kind = 'component' | 'rules' | 'library' | 'pattern' | 'copy';
type Base = 'v1' | 'v2';
type Schema = Record<string, unknown>;

/** One case: a base, the edits that make it, and `checkPack`'s verdict on the result. */
export interface ConformanceCase {
	/** The base, the file and pointer it changes, and the change, for a generated case. */
	name: string;
	base: Base;
	/** What a hand case breaks; a generated case's name says it. */
	description?: string;
	edits: ConformanceEdit[];
	problems: ConformanceProblem[];
	/** Present when a file-at-a-time JSON Schema check accepts the case: why it cannot see it. */
	jsonSchema?: string;
	/** A reader meant to answer otherwise than `checkPack`: its problems and why. */
	readers?: Record<string, ReaderDifference>;
}

const ZOD: Record<Base, Partial<Record<Kind, z.ZodType>>> = {
	v1: { component: packComponentV1Schema, rules: packRulesV1Schema, library: packLibraryV1Schema },
	v2: {
		component: packComponentSchema,
		rules: packRulesSchema,
		library: packLibrarySchema,
		pattern: packPatternSchema,
		copy: packCopySchema,
	},
};

export const kindOf = (path: string): Kind => {
	if (path.startsWith('rules/')) return 'rules';
	if (path.endsWith('/library.json')) return 'library';
	if (path.includes('/patterns/'))
		return (path.split('/patterns/')[1] ?? '').includes('/') ? 'copy' : 'pattern';
	return 'component';
};

/** Zod's JSON Schema of a file kind, as `packJsonSchemas` writes it for format 2. */
export const jsonSchemaOf = (schema: z.ZodType) =>
	z.toJSONSchema(schema, { io: 'input' }) as Schema;

const jsonType = (value: unknown) =>
	value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value;
const escapeKey = (key: string) => key.replaceAll('~', '~0').replaceAll('/', '~1');
const branchesOf = (node: Schema) => (node.anyOf ?? node.oneOf) as Schema[] | undefined;
/** A union of shapes (Zod's `union`), as against a refinement Zod writes as `anyOf`. */
const isUnion = (node: Schema) =>
	branchesOf(node)?.every((branch) => 'type' in branch || 'const' in branch || 'enum' in branch) ??
	false;
const unionKey = (node: Schema) => ('anyOf' in node ? 'anyOf' : 'oneOf');
const isText = (node: Schema) =>
	typeof node.pattern === 'string' && node.pattern.startsWith('^[^\\u0000');
const isSingleLine = (node: Schema) => String(node.pattern).includes('\\u000B') === false;

/** Strings that sit inside some identifier patterns and outside others. */
const PROBES = [
	'',
	'select',
	'Escape',
	'example-select',
	'field.labelling',
	'a..b',
	'--toggle',
	'example/select',
	'@scope/name',
	'a_b',
	'$value',
	'1.0.0',
	`sha256:${'a'.repeat(64)}`,
	'a'.repeat(40),
	'x-',
	'a:b',
	'!',
];

/** Every pattern a reader could put at a string's place: each identifier's, and text's two. */
const PATTERN_SOURCES = [
	...new Set([
		...Object.values(PACK_PATTERNS).map((pattern) => pattern.source),
		'^[^\\u0000-\\u001F\\u007F-\\u009F\\u202A-\\u202E\\u2066-\\u2069]*$',
		'^[^\\u0000-\\u0008\\u000B-\\u001F\\u007F-\\u009F\\u202A-\\u202E\\u2066-\\u2069]*$',
	]),
].map((source) => new RegExp(source, 'u'));

/**
 * The fewest probes that tell this place's value check apart from every other pattern: for each
 * pattern a reader could wrongly use here, one probe the two disagree on. Greedy, in probe order.
 */
function separatingProbes(walk: Walk, pointer: string, node: Schema): string[] {
	const accepts = (probe: string) => walk.accepts(pointer, node, probe);
	let open = PATTERN_SOURCES.filter((pattern) =>
		PROBES.some((probe) => pattern.test(probe) !== accepts(probe))
	);
	const chosen: string[] = [];
	while (open.length > 0) {
		let best: string | undefined;
		let bestCount = 0;
		for (const probe of PROBES) {
			const count = open.filter((pattern) => pattern.test(probe) !== accepts(probe)).length;
			if (count > bestCount) [best, bestCount] = [probe, count];
		}
		if (best === undefined) break;
		chosen.push(best);
		const picked = best;
		open = open.filter((pattern) => pattern.test(picked) === accepts(picked));
	}
	// One value it takes, when a probe is one, so a reader that refuses everything is caught too.
	const taken = PROBES.find(accepts);
	if (taken !== undefined && !chosen.some(accepts)) chosen.push(taken);
	return chosen;
}

interface Occurrence {
	path: string;
	at: string;
	value: unknown;
	/** For a map key: the key, `at` being the entry's pointer. */
	key?: string;
}

class Walk {
	readonly occurrences = new Map<string, Occurrence[]>();
	readonly nodes = new Map<string, Schema>();
	private readonly ajv = new Ajv2020({ strict: false });
	private readonly compiled = new Map<string, ValidateFunction>();

	accepts(pointer: string, node: Schema, value: unknown) {
		let check = this.compiled.get(pointer);
		if (!check) {
			check = this.ajv.compile(node);
			this.compiled.set(pointer, check);
		}
		return check(value) as boolean;
	}

	/** Every place in the schema a constraint can sit, unions' branches included. */
	enumerate(node: Schema, pointer: string) {
		this.nodes.set(pointer, node);
		if (isUnion(node))
			(branchesOf(node) as Schema[]).forEach((branch, index) => {
				this.enumerate(branch, `${pointer}/${unionKey(node)}/${index}`);
			});
		for (const [key, child] of Object.entries((node.properties ?? {}) as Record<string, Schema>))
			this.enumerate(child, `${pointer}/properties/${escapeKey(key)}`);
		if (node.items && typeof node.items === 'object')
			this.enumerate(node.items as Schema, `${pointer}/items`);
		if (node.additionalProperties && typeof node.additionalProperties === 'object')
			this.enumerate(node.additionalProperties as Schema, `${pointer}/additionalProperties`);
		if (node.propertyNames && typeof node.propertyNames === 'object')
			this.enumerate(node.propertyNames as Schema, `${pointer}/propertyNames`);
	}

	/** Records where each schema place occurs in a file. */
	visit(node: Schema, pointer: string, value: unknown, path: string, at: string) {
		const list = this.occurrences.get(pointer) ?? [];
		list.push({ path, at, value });
		this.occurrences.set(pointer, list);
		if (isUnion(node)) {
			const branches = branchesOf(node) as Schema[];
			const index = branches.findIndex((branch, item) =>
				this.accepts(`${pointer}/${unionKey(node)}/${item}`, branch, value)
			);
			const branch = branches[index];
			if (branch) this.visit(branch, `${pointer}/${unionKey(node)}/${index}`, value, path, at);
			return;
		}
		if (jsonType(value) === 'object') {
			const properties = (node.properties ?? {}) as Record<string, Schema>;
			for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
				const entryAt = `${at}/${escapeKey(key)}`;
				if (properties[key])
					this.visit(
						properties[key],
						`${pointer}/properties/${escapeKey(key)}`,
						child,
						path,
						entryAt
					);
				else if (node.additionalProperties && typeof node.additionalProperties === 'object') {
					this.visit(
						node.additionalProperties as Schema,
						`${pointer}/additionalProperties`,
						child,
						path,
						entryAt
					);
					if (node.propertyNames) {
						const names = this.occurrences.get(`${pointer}/propertyNames`) ?? [];
						names.push({ path, at: entryAt, value: key, key });
						this.occurrences.set(`${pointer}/propertyNames`, names);
					}
				}
			}
		}
		if (Array.isArray(value) && node.items && typeof node.items === 'object')
			value.forEach((item, index) => {
				this.visit(node.items as Schema, `${pointer}/items`, item, path, `${at}/${index}`);
			});
	}
}

interface Candidate {
	label: string;
	edits: ConformanceEdit[];
	/**
	 * `reject`: the change breaks the constraint, so the JSON Schema must refuse it. `limit`: a value
	 * at or past a boundary that may hold or not; it is kept with whatever verdict it gets.
	 */
	intent: 'reject' | 'limit';
}

const WRONG_TYPES: unknown[] = [7, '7', true, {}, [], null, 1.5];

function candidates(walk: Walk, pointer: string, node: Schema, occurrences: Occurrence[]) {
	const out: Candidate[] = [];
	const first = occurrences[0] as Occurrence;
	const { path, at, value } = first;
	const set = (label: string, next: unknown, intent: Candidate['intent'] = 'reject') =>
		out.push({ label, edits: [{ op: 'set', path, at, value: next }], intent });

	if (first.key !== undefined) {
		const key = first.key;
		const rename = (label: string, to: string, intent: Candidate['intent']) => {
			if (to !== key) out.push({ label, edits: [{ op: 'rename', path, at, to }], intent });
		};
		for (const probe of separatingProbes(walk, pointer, node))
			rename(`key ${JSON.stringify(probe)}`, probe, 'limit');
		if (typeof node.maxLength === 'number') {
			rename('key too long', key.padEnd(node.maxLength + 1, 'a'), 'reject');
			rename('key at its longest', key.padEnd(node.maxLength, 'a'), 'limit');
			// Too long and of the wrong shape: Zod's `invalid_key` is still one problem.
			rename('key bad and too long', '!'.repeat(node.maxLength + 1), 'reject');
		}
		if (Array.isArray(node.allOf) && key.includes('/'))
			rename('key segment too long', `${key.split('/')[0]}/${'a'.repeat(65)}`, 'reject');
		// A bad key's value goes unchecked, and the map's own refinements do not run.
		const entryAt = `${at.slice(0, at.lastIndexOf('/'))}/!`;
		out.push({
			label: 'bad key with a bad value',
			edits: [
				{ op: 'rename', path, at, to: '!' },
				{ op: 'set', path, at: entryAt, value: 7 },
			],
			intent: 'reject',
		});
		const map = walk.nodes.get(pointer.slice(0, -'/propertyNames'.length));
		if (typeof map?.maxProperties === 'number')
			out.push({
				label: 'bad key in too many keys',
				edits: [
					{ op: 'grow', path, at: at.slice(0, at.lastIndexOf('/')), to: map.maxProperties + 1 },
					{ op: 'rename', path, at, to: '!' },
				],
				intent: 'reject',
			});
		return out;
	}

	const wrong = WRONG_TYPES.find(
		(item) => jsonType(item) !== jsonType(value) && !walk.accepts(pointer, node, item)
	);
	// A union's branch shares its value's type with the union, which states the wrong type once.
	const branch = /\/(?:anyOf|oneOf)\/\d+$/.test(pointer);
	if (!branch && (wrong !== undefined || at === '')) set('type', at === '' ? [] : wrong);
	if ('const' in node) {
		const constant = node.const;
		set('const', typeof constant === 'number' ? constant + 1 : `${String(constant)}x`);
	}
	if (Array.isArray(node.enum)) {
		for (const member of node.enum)
			if (member !== value) set(`enum ${String(member)}`, member, 'limit');
		set('enum other', 'other');
	}
	const type = node.type;
	if (type === 'string' && typeof value === 'string' && !('const' in node) && !node.enum) {
		const length = [...value].length;
		const max = node.maxLength as number | undefined;
		const min = (node.minLength as number | undefined) ?? 0;
		if (max !== undefined) {
			if (length <= max)
				out.push({
					label: 'too long',
					edits: [{ op: 'pad', path, at, to: max + 1 }],
					intent: 'reject',
				});
			if (length < max)
				out.push({
					label: 'at its longest',
					edits: [{ op: 'pad', path, at, to: max }],
					intent: 'limit',
				});
		}
		if (min >= 1) set('empty', '');
		else if (value !== '') set('empty', '', 'limit');
		if (isText(node)) {
			if (isSingleLine(node)) set('line break', `${value}\n`);
			else {
				set('bell', `${value}\u0007`);
				set('line break', `${value}\n\t`, 'limit');
			}
			set('bidirectional override', `${value}\u202e`);
		} else if (node.pattern !== undefined || isUnion(node)) {
			for (const probe of separatingProbes(walk, pointer, node))
				if (probe !== value) set(`probe ${JSON.stringify(probe)}`, probe, 'limit');
			// Too long and of the wrong shape: each is a problem of its own.
			if (max !== undefined) set('bad and too long', '!'.repeat(max + 1));
		}
		if (Array.isArray(node.allOf) && value.includes('/'))
			set('segment too long', `${value.split('/')[0]}/${'a'.repeat(65)}`);
	}
	if (type === 'integer' && typeof value === 'number') {
		set('fraction', value + 0.5);
		const minimum = node.minimum as number | undefined;
		const maximum = node.maximum as number | undefined;
		if (minimum !== undefined) {
			set('below its least', minimum - 1);
			if (minimum !== value) set('at its least', minimum, 'limit');
		}
		if (maximum !== undefined && maximum < Number.MAX_SAFE_INTEGER) {
			set('above its most', maximum + 1);
			if (maximum !== value) set('at its most', maximum, 'limit');
		}
		set('unsafe', 2 ** 53);
	}
	if (type === 'array') {
		const filled = occurrences.find((item) => Array.isArray(item.value) && item.value.length > 0);
		const maxItems = node.maxItems as number | undefined;
		if (maxItems !== undefined && filled)
			out.push({
				label: 'too many',
				edits: [{ op: 'grow', path: filled.path, at: filled.at, to: maxItems + 1 }],
				intent: 'reject',
			});
		if (typeof node.minItems === 'number' && node.minItems >= 1) set('too few', []);
		if (node.uniqueItems && filled) {
			const items = filled.value as unknown[];
			out.push({
				label: 'repeated',
				edits: [{ op: 'set', path: filled.path, at: filled.at, value: [items[0], items[0]] }],
				intent: 'reject',
			});
		}
	}
	if (type === 'object' && jsonType(value) === 'object') {
		const map = value as Record<string, unknown>;
		if (node.additionalProperties === false)
			out.push({
				label: 'unknown key',
				edits: [{ op: 'set', path, at: `${at}/unknownKey`, value: 1 }],
				intent: 'reject',
			});
		for (const key of (node.required ?? []) as string[])
			if (key in map)
				out.push({
					label: `without ${key}`,
					edits: [{ op: 'remove', path, at: `${at}/${escapeKey(key)}` }],
					intent: 'reject',
				});
		if (typeof node.minProperties === 'number' && node.minProperties >= 1) set('no keys', {});
		// Zod strips an unknown key before an object's refinements run, so they see the object without
		// it: one with only an unknown key is refined as an empty one.
		const refined =
			typeof node.minProperties === 'number' ||
			'not' in node ||
			(Array.isArray(node.anyOf) && !isUnion(node));
		if (node.additionalProperties === false && refined)
			set('only an unknown key', { unknownKey: 1 });
		const maxProperties = node.maxProperties as number | undefined;
		const filled = occurrences.find(
			(item) => jsonType(item.value) === 'object' && Object.keys(item.value as object).length > 0
		);
		if (maxProperties !== undefined && filled)
			out.push({
				label: 'too many keys',
				edits: [{ op: 'grow', path: filled.path, at: filled.at, to: maxProperties + 1 }],
				intent: 'reject',
			});
	}
	return out;
}

/** The refinements (`.refine`, `.superRefine`) on objects, arrays and maps of a Zod schema. */
function census(schema: z.ZodType, at: string, out: Map<string, number>) {
	const def = (schema as unknown as { _zod: { def: Record<string, unknown> } })._zod.def;
	const checks = (def.checks ?? []) as { _zod: { def: { check: string } } }[];
	const custom = checks.filter((check) => check._zod.def.check === 'custom').length;
	if (custom > 0 && def.type !== 'string') out.set(at, (out.get(at) ?? 0) + custom);
	const child = (next: unknown, where: string) => census(next as z.ZodType, where, out);
	if (def.type === 'object')
		for (const [key, value] of Object.entries(def.shape as Record<string, unknown>))
			child(value, `${at}/${key}`);
	else if (def.type === 'array') child(def.element, `${at}/*`);
	else if (def.type === 'record') child(def.valueType, `${at}/*`);
	else if (def.type === 'optional' || def.type === 'nullable') child(def.innerType, at);
	else if (def.type === 'union') for (const option of def.options as unknown[]) child(option, at);
}

/** The label `candidates` gives the case a JSON Schema keyword turns into. */
const KEYWORD_LABELS: Record<string, string> = {
	maxProperties: 'too many keys',
	minProperties: 'no keys',
	uniqueItems: 'repeated',
};

/** Whether the generator wrote a case for `keyword` at a place `at` names (`*`: any segment). */
function hasKeywordCase(
	cases: readonly ConformanceCase[],
	base: Base,
	kind: Kind,
	at: string,
	keyword: string
) {
	const label = KEYWORD_LABELS[keyword];
	if (!label) throw new Error(`No case label for the keyword ${keyword}`);
	const place = new RegExp(`^${at.replaceAll('.', '\\.').replaceAll('*', '[^/]+')}$`);
	return cases.some((entry) => {
		const first = entry.edits[0] as { path: string; at?: string };
		return (
			entry.base === base &&
			kindOf(first.path) === kind &&
			entry.name.endsWith(` ${label}`) &&
			place.test(first.at ?? '')
		);
	});
}

/**
 * Every refinement (`.refine`, `.superRefine`) on an object, array or map of the Zod schemas has a
 * `REFINEMENTS` entry with its count, and each entry's cases exist. A string's refinements are
 * the text and identifier rules, which Zod writes into the JSON Schema as `maxLength`, `pattern`,
 * `anyOf` and `allOf`, so the walk covers them.
 */
function checkCensus(cases: readonly ConformanceCase[]) {
	const names = new Set(cases.map((item) => item.name));
	const problems: string[] = [];
	for (const base of ['v1', 'v2'] as const)
		for (const [kind, schema] of Object.entries(ZOD[base]) as [Kind, z.ZodType][]) {
			const found = new Map<string, number>();
			census(schema, '', found);
			const format = base === 'v1' ? 1 : 2;
			for (const [at, count] of found) {
				const entry = REFINEMENTS.find(
					(item) => item.kind === kind && item.format === format && item.at === at
				);
				if (entry?.count !== count)
					problems.push(
						`${base} ${kind} ${at || '/'}: ${count} refinement(s) without a REFINEMENTS entry`
					);
				for (const name of entry?.covered.cases ?? [])
					if (!names.has(name)) problems.push(`${base} ${kind} ${at}: no case ${name}`);
				const keyword = entry?.covered.keyword;
				if (keyword && !hasKeywordCase(cases, base, kind, at, keyword))
					problems.push(`${base} ${kind} ${at}: no generated ${keyword} case`);
			}
			for (const entry of REFINEMENTS.filter(
				(item) => item.kind === kind && item.format === format
			))
				if (!found.has(entry.at))
					problems.push(`${base} ${kind} ${entry.at}: stale REFINEMENTS entry`);
		}
	if (problems.length > 0) throw new Error(`Refinement census:\n${problems.join('\n')}`);
}

/** Where a JSON Schema accepts a value `checkPack` refuses, by instance pointer, and why. */
const JSON_SCHEMA_BLIND = [
	{
		at: /\/viewport\/(?:min|max)(?:Width|Height)$/,
		reason: 'JSON Schema states no comparison between two values',
	},
];

const shapeCodes = new Set([
	'FORMAT_UNSUPPORTED',
	'SCHEMA_INVALID',
	'IDENTIFIER_INVALID',
	'TEXT_TOO_LONG',
	'TEXT_INVALID',
]);

/** The corpus: each base's files and every case, in a stable order. */
export function conformanceCorpus(): {
	bases: Record<Base, Map<string, Uint8Array>>;
	cases: ConformanceCase[];
} {
	const bases = conformanceBases();
	const cases: ConformanceCase[] = [];
	const seen = new Set<string>();
	const fileValidators = new Map<string, ValidateFunction>();
	const ajv = new Ajv2020({ strict: false });
	const validatorFor = (base: Base, kind: Kind) => {
		const key = `${base}:${kind}`;
		let check = fileValidators.get(key);
		if (!check) {
			const schema = ZOD[base][kind];
			if (!schema) throw new Error(`No ${kind} schema in ${base}`);
			check = ajv.compile(jsonSchemaOf(schema));
			fileValidators.set(key, check);
		}
		return check;
	};
	const verdict = (files: PackFiles) =>
		bareProblems(checkPack(files, { form: 'exported' }).problems);

	for (const base of ['v1', 'v2'] as const) {
		const files = bases[base];
		const baseProblems = checkPack(files, { form: 'exported' }).problems;
		if (baseProblems.length > 0)
			throw new Error(
				`The ${base} base is not valid: ${JSON.stringify(bareProblems(baseProblems))}`
			);
		const uncovered: string[] = [];
		for (const [kind, schema] of Object.entries(ZOD[base]) as [Kind, z.ZodType][]) {
			const walk = new Walk();
			const root = jsonSchemaOf(schema);
			walk.enumerate(root, '');
			const paths = [...files.keys()].filter((path) => kindOf(path) === kind).sort();
			for (const path of paths)
				walk.visit(root, '', JSON.parse(new TextDecoder().decode(files.get(path))), path, '');
			for (const [pointer, node] of walk.nodes) {
				const occurrences = walk.occurrences.get(pointer) ?? [];
				if (occurrences.length === 0) {
					uncovered.push(`${kind} ${pointer || '/'}`);
					continue;
				}
				for (const candidate of candidates(walk, pointer, node, occurrences)) {
					const key = `${base}:${JSON.stringify(candidate.edits)}`;
					if (seen.has(key)) continue;
					seen.add(key);
					const edited = applyConformanceEdits(files, candidate.edits);
					const editedPath = (candidate.edits[0] as ConformanceEdit).path;
					const fileOk = validatorFor(
						base,
						kind
					)(JSON.parse(new TextDecoder().decode(edited.get(editedPath)))) as boolean;
					const first = candidate.edits[0] as { at: string };
					const name = `${base}:${editedPath}#${first.at} ${candidate.label}`;
					const problems = verdict(edited);
					if (candidate.intent === 'reject' && fileOk)
						throw new Error(`${name}: the JSON Schema accepts a change meant to break it`);
					if (!fileOk && problems.length === 0)
						throw new Error(`${name}: checkPack accepts what the JSON Schema refuses`);
					if (!fileOk && !problems.some((problem) => problem.path === editedPath))
						throw new Error(`${name}: no problem in the file it changes`);
					const blind = fileOk
						? JSON_SCHEMA_BLIND.find((item) => item.at.test(first.at))?.reason
						: undefined;
					if (
						fileOk &&
						!blind &&
						problems.some((problem) => problem.path === editedPath && shapeCodes.has(problem.code))
					)
						throw new Error(`${name}: the JSON Schema accepts a shape checkPack refuses`);
					const refused = problems.some((problem) => problem.path === editedPath);
					cases.push({
						name,
						base,
						edits: candidate.edits,
						problems,
						...(blind && refused ? { jsonSchema: blind } : {}),
					});
				}
			}
		}
		if (uncovered.length > 0)
			throw new Error(`The ${base} base reaches no value at:\n${uncovered.join('\n')}`);
	}

	for (const hand of HAND_CASES) {
		const problems = verdict(applyConformanceEdits(bases[hand.base], hand.edits));
		if (problems.length === 0 && !hand.readers)
			throw new Error(`${hand.name}: checkPack accepts it`);
		for (const [reader, difference] of Object.entries(hand.readers ?? {}))
			if (!difference.reason.trim()) throw new Error(`${hand.name}: ${reader} gives no reason`);
		const { jsonSchema, ...rest } = hand;
		const shaped = problems.every((problem) => shapeCodes.has(problem.code));
		const single = new Set(hand.edits.map((change) => change.path)).size === 1;
		const path = (hand.edits[0] as ConformanceEdit).path;
		if (
			shaped &&
			single &&
			ZOD[hand.base][kindOf(path)] &&
			hand.edits.every((change) => change.op !== 'raw')
		) {
			const edited = applyConformanceEdits(bases[hand.base], hand.edits);
			const accepted = validatorFor(
				hand.base,
				kindOf(path)
			)(JSON.parse(new TextDecoder().decode(edited.get(path))));
			if (accepted && !jsonSchema)
				throw new Error(`${hand.name}: the JSON Schema accepts it; say why in \`jsonSchema\``);
			if (!accepted && jsonSchema)
				throw new Error(`${hand.name}: the JSON Schema refuses it, so drop \`jsonSchema\``);
		}
		cases.push({ ...rest, problems, ...(jsonSchema ? { jsonSchema } : {}) });
	}
	checkCensus(cases);
	return { bases, cases };
}

/**
 * The committed files under `fixtures/pack/conformance/`, by their path there, from a corpus already
 * built (the test that compares them reuses its verdicts) or a new one.
 */
export function conformanceFiles(
	corpus: ReturnType<typeof conformanceCorpus> = conformanceCorpus()
): Map<string, string> {
	const { bases, cases } = corpus;
	const out = new Map<string, string>();
	for (const [base, files] of Object.entries(bases))
		for (const [path, bytes] of files) out.set(`${base}/${path}`, new TextDecoder().decode(bytes));
	// One case per line, so a change to the corpus is a change to the lines of the cases it moves.
	const header = {
		bases: Object.keys(bases),
		description:
			'Generated by foundations/specimen/fixtures/pack-conformance.ts from the Zod schemas; do not edit. Each case is its base pack (the directory of that name) with its edits applied as fixtures/pack-conformance-apply.ts defines, and problems is checkPack’s exported-form verdict, which every reader must give.',
	};
	const lines = cases.map((entry) => `\t\t${JSON.stringify(entry)}`);
	out.set(
		'cases.json',
		`${JSON.stringify(header, null, '\t').slice(0, -2)},\n\t"cases": [\n${lines.join(',\n')}\n\t]\n}\n`
	);
	return out;
}
