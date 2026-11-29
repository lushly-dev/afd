/**
 * The files generated from the pack format's one source, the Zod schemas: the JSON Schema of each
 * format 2 file kind (`schema/pack/`) and the conformance corpus (`fixtures/pack/conformance/`).
 * A change to the schemas fails here until `pnpm -F @lushly-dev/specimen pack:generate` rewrites
 * them, and the corpus's verdicts then hold every reader to the change: this test holds
 * `checkPack` and the JSON Schema files to them, and Umbel's components plugin holds its Rust
 * reader to them (`endpoints/umbel/plugins/components/tests/it/conformance.rs`).
 */
import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { beforeAll, describe, expect, it } from 'vitest';
import {
	type ConformanceCase,
	conformanceCorpus,
	conformanceFiles,
	jsonSchemaOf,
	kindOf,
} from '../fixtures/pack-conformance.js';
import { applyConformanceEdits, bareProblems } from '../fixtures/pack-conformance-apply.js';
import {
	checkPack,
	packComponentV1Schema,
	packJsonSchemas,
	packLibraryV1Schema,
	packRulesV1Schema,
	readPackFiles,
} from './pack.js';

const schemaRoot = fileURLToPath(new URL('../schema/pack/', import.meta.url));
const corpusRoot = fileURLToPath(new URL('../fixtures/pack/conformance/', import.meta.url));
const REGENERATE = 'run `pnpm -F @lushly-dev/specimen pack:generate` and commit the result';

/**
 * Generating the corpus runs `checkPack` once on each of its 2,000-odd cases, nearly all of this
 * file's work, and it is done once for the file. With coverage it took 6.5 s alone at a load
 * average of 55, 19 to 31 s in full suite runs at load averages of 150 to 190, and 55 s in a full
 * `pnpm check` (#3208), the slowest seen. The same load moved it threefold within minutes, so the
 * tests that may generate the corpus get three times that slowest run; the others keep the
 * suite's 30 s.
 */
const GENERATE_TIMEOUT = 180_000;

type Corpus = ReturnType<typeof conformanceCorpus>;
let generation: { corpus: Corpus } | { error: unknown } | undefined;

/** The corpus as the generator builds it, built once for every test that needs it. */
function generated(): Corpus {
	if (!generation)
		try {
			generation = { corpus: conformanceCorpus() };
		} catch (error) {
			generation = { error };
		}
	if ('error' in generation) throw generation.error;
	return generation.corpus;
}

const caseKey = (base: string, edits: unknown) => `${base}:${JSON.stringify(edits)}`;

/**
 * The generator's cases, by base and edits, for each base whose bytes are the committed base's,
 * and none when the generator fails. Where a committed case's edits are strictly equal to one of
 * these, its recorded verdict is the one `checkPack` gives the committed case: applying edits and
 * checking a pack keep no state, and `checkPack` answers the same whatever order the files come in
 * (pack.test.ts holds that), so reading the base from disk in another order changes nothing.
 */
function generatedCases(committed: Record<string, Map<string, Uint8Array>>) {
	const cases = new Map<string, ConformanceCase>();
	let corpus: Corpus;
	try {
		corpus = generated();
	} catch {
		return cases;
	}
	const sameBase = new Set(
		Object.entries(corpus.bases)
			.filter(([base, files]) => {
				const other = committed[base];
				return (
					other !== undefined &&
					other.size === files.size &&
					[...files].every(([path, bytes]) => {
						const theirs = other.get(path);
						return theirs !== undefined && Buffer.compare(bytes, theirs) === 0;
					})
				);
			})
			.map(([base]) => base)
	);
	for (const entry of corpus.cases)
		if (sameBase.has(entry.base)) cases.set(caseKey(entry.base, entry.edits), entry);
	return cases;
}

async function listFiles(root: string): Promise<string[]> {
	if (!existsSync(root)) return [];
	return (await readdir(root, { recursive: true, withFileTypes: true }))
		.filter((entry) => entry.isFile())
		.map((entry) => relative(root, join(entry.parentPath, entry.name)).split(sep).join('/'))
		.sort();
}

describe('files generated from the Zod schemas', () => {
	it('commits each JSON Schema file as packJsonSchemas writes it', async () => {
		const schemas = packJsonSchemas();
		for (const [kind, schema] of Object.entries(schemas))
			await expect(`${JSON.stringify(schema, null, '\t')}\n`, REGENERATE).toMatchFileSnapshot(
				join(schemaRoot, `${kind}.schema.json`)
			);
		expect(await listFiles(schemaRoot)).toEqual(
			Object.keys(schemas)
				.map((kind) => `${kind}.schema.json`)
				.sort()
		);
	});

	it(
		'commits the conformance corpus as the generator writes it',
		async () => {
			const files = conformanceFiles(generated());
			for (const [path, text] of files)
				await expect(text, REGENERATE).toMatchFileSnapshot(join(corpusRoot, path));
			expect(await listFiles(corpusRoot), 'a file the generator no longer writes').toEqual(
				[...files.keys()].sort()
			);
		},
		GENERATE_TIMEOUT
	);
});

describe('the conformance corpus', () => {
	// Read when the tests run, not when they are collected, so `pack:generate` writes a corpus that
	// is missing or stale before these read it.
	let manifest: { bases: ('v1' | 'v2')[]; cases: ConformanceCase[] };
	let bases: Record<'v1' | 'v2', Map<string, Uint8Array>>;
	beforeAll(async () => {
		manifest = JSON.parse(await readFile(join(corpusRoot, 'cases.json'), 'utf8'));
		bases = Object.fromEntries(
			await Promise.all(
				manifest.bases.map(
					async (base) => [base, await readPackFiles(join(corpusRoot, base))] as const
				)
			)
		) as typeof bases;
	});

	it('records each reader difference with its answer and a reason', () => {
		for (const entry of manifest.cases)
			for (const [reader, difference] of Object.entries(entry.readers ?? {})) {
				expect(difference.reason.trim(), `${entry.name}: ${reader}`).not.toBe('');
				expect(difference.problems, `${entry.name}: ${reader}`).not.toEqual(entry.problems);
			}
	});

	it('has a valid base for each format version a reader reads', () => {
		expect(manifest.bases).toEqual(['v1', 'v2']);
		for (const base of manifest.bases)
			expect(checkPack(bases[base], { form: 'exported' }).problems, base).toEqual([]);
	});

	// checkPack runs here only on a case the generator's own run did not answer; with a fresh corpus
	// that is none. Run alone, this test generates the corpus first, and when the generator fails or
	// a committed base differs, it checks those cases itself, so it can cost up to twice the
	// generating work, inside the limit.
	it(
		'gives each case its recorded verdict from checkPack',
		() => {
			expect(manifest.cases.length).toBeGreaterThan(1000);
			const known = generatedCases(bases);
			for (const entry of manifest.cases) {
				const generatedCase = known.get(caseKey(entry.base, entry.edits));
				const problems =
					generatedCase && isDeepStrictEqual(generatedCase.edits, entry.edits)
						? generatedCase.problems
						: bareProblems(
								checkPack(applyConformanceEdits(bases[entry.base], entry.edits), {
									form: 'exported',
								}).problems
							);
				expect(problems, entry.name).toEqual(entry.problems);
			}
		},
		GENERATE_TIMEOUT
	);

	it('gives each one-file shape case a JSON Schema refusal, except where it says why not', async () => {
		const ajv = new Ajv2020({ strict: false });
		const published = Object.fromEntries(
			await Promise.all(
				['component', 'rules', 'library', 'pattern', 'copy'].map(async (kind) => [
					kind,
					ajv.compile(
						JSON.parse(await readFile(join(schemaRoot, `${kind}.schema.json`), 'utf8')) as object
					),
				])
			)
		);
		const validate = {
			v1: {
				component: ajv.compile(jsonSchemaOf(packComponentV1Schema)),
				rules: ajv.compile(jsonSchemaOf(packRulesV1Schema)),
				library: ajv.compile(jsonSchemaOf(packLibraryV1Schema)),
			},
			v2: published,
		} as Record<'v1' | 'v2', Record<string, ReturnType<typeof ajv.compile>>>;
		const shape = new Set([
			'FORMAT_UNSUPPORTED',
			'SCHEMA_INVALID',
			'IDENTIFIER_INVALID',
			'TEXT_TOO_LONG',
			'TEXT_INVALID',
		]);
		let checked = 0;
		for (const entry of manifest.cases) {
			const paths = new Set(entry.edits.map((change) => change.path));
			const [path] = paths;
			if (paths.size !== 1 || path === undefined) continue;
			// Where a reader difference is on record, checkPack has the gap it names; the JSON Schema
			// is held to checkPack only where the readers agree.
			if (entry.readers) continue;
			const files = applyConformanceEdits(bases[entry.base], entry.edits);
			const bytes = files.get(path);
			const check = validate[entry.base][kindOf(path)];
			if (!bytes || !check) continue;
			let value: unknown;
			try {
				value = JSON.parse(new TextDecoder().decode(bytes));
			} catch {
				continue;
			}
			const own = entry.problems.filter((problem) => problem.path === path);
			const refused = own.length > 0 && own.every((problem) => shape.has(problem.code));
			const accepted = check(value) as boolean;
			if (entry.jsonSchema) expect(accepted, `${entry.name}: ${entry.jsonSchema}`).toBe(true);
			else if (refused) expect(accepted, entry.name).toBe(false);
			else if (own.length === 0) expect(accepted, entry.name).toBe(true);
			checked++;
		}
		expect(checked).toBeGreaterThan(1000);
	});
});
