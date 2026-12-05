/**
 * TEST ONLY: what every TypeScript test of `spec/vectors/` shares (#3156). It is not part of the
 * package: the build compiles `src/` alone. The MCP drivers are beside it (`mcp-http.ts`, and the
 * SDK and stdio ones in `packages/server/test-support/mcp-clients.ts`).
 *
 * - `loadVectors(name)` reads one file under `spec/vectors/`, and `loadSpec(path)` one elsewhere
 *   under `spec/` (a schema, the registry) that a vector test reads beside it.
 *   `loadVectorsFor(name, profiles)` reads a file as an implementation that claims only those
 *   profiles runs it, the core alone by default (#2904).
 * - `gapFor` and `expectNoGap`: the file's `gaps` entry for TypeScript.
 * - `namedCases`: a section's cases by name, some skipped by name with a reason. A skipped name
 *   the file no longer has fails the suite, so a stale skip cannot outlive its case. `caseRows`
 *   gives a section run whole as `it.each` rows.
 * - `expectResult`: a case's expected `CommandResult`, for the generic members only (success,
 *   error code, data, retryable). Feature checks stay in their files.
 */
import { readFileSync } from 'node:fs';
import { expect } from 'vitest';

/** The name this language has in a vector file's `gaps`. */
export const LANGUAGE = 'typescript';

const SPEC_DIR = new URL('../../../spec/', import.meta.url);

/** The repository's `spec/` folder, for a test that needs a path rather than the parsed JSON. */
export const SPEC_ROOT = SPEC_DIR;

/**
 * Reads and parses a JSON file under `spec/`, such as `schema/error.json`.
 *
 * The type is the caller's reading of the file: nothing checks it.
 */
// biome-ignore lint/suspicious/noExplicitAny: vector JSON is read loosely unless the caller types it
export function loadSpec<T = any>(path: string): T {
	return JSON.parse(readFileSync(new URL(path, SPEC_DIR), 'utf8')) as T;
}

/** Reads and parses `spec/vectors/<name>`; the `.json` is optional. */
// biome-ignore lint/suspicious/noExplicitAny: vector JSON is read loosely unless the caller types it
export function loadVectors<T = any>(name: string): T {
	return loadSpec<T>(`vectors/${name.endsWith('.json') ? name : `${name}.json`}`);
}

/**
 * Imports `spec/vectors/generate-<name>.mjs`, the generator that wrote a generated vector file,
 * for a test that rebuilds the file's cases from it.
 */
// biome-ignore lint/suspicious/noExplicitAny: the caller names the generator's exports
export async function loadGenerator<T = any>(name: string): Promise<T> {
	return (await import(new URL(`vectors/generate-${name}.mjs`, SPEC_DIR).href)) as T;
}

/** A vector file's `gaps`: what each language does not implement yet, and why. */
export interface WithGaps {
	gaps?: Record<string, unknown>;
}

/** TypeScript's entry in the file's `gaps`, or `undefined` when TypeScript has none. */
export function gapFor(file: WithGaps): unknown {
	return file.gaps?.[LANGUAGE];
}

/**
 * Asserts that the file lists no gap for TypeScript; with `everyLanguage`, that it lists none for
 * any language.
 */
export function expectNoGap(file: WithGaps, options: { everyLanguage?: boolean } = {}): void {
	if (options.everyLanguage) expect(Object.keys(file.gaps ?? {})).toEqual([]);
	else expect(gapFor(file)).toBeUndefined();
}

/** One case of a section, by name, and the reason it is skipped, if it is. */
export interface NamedCase<C> {
	name: string;
	/** The test title: the name, and the skip reason in parentheses for a skipped case. */
	title: string;
	case: C;
	skip?: string;
}

export interface NamedCaseOptions<C> {
	/** A case's name. Default: its `name`, else its `description`, else its `id`. */
	name?: (item: C) => string;
	/**
	 * The cases this language skips, by name, each with its reason. Every name must be one of the
	 * section's, or `namedCases` throws.
	 */
	skip?: Readonly<Record<string, string>>;
	/** A rule that skips a case for a reason, such as another engine's case; `undefined` runs it. */
	skipWhen?: (item: C) => string | undefined;
}

function defaultName(item: unknown): string {
	const named = item as { name?: unknown; description?: unknown; id?: unknown };
	const name = named.name ?? named.description ?? named.id;
	if (typeof name !== 'string') {
		throw new Error(`a vector case has no name, description or id: ${JSON.stringify(item)}`);
	}
	return name;
}

/**
 * A section's cases with their names and skip reasons, in file order. Throws when a name in
 * `skip` is not a case of the section.
 */
export function namedCases<C>(
	cases: readonly C[],
	options: NamedCaseOptions<C> = {}
): NamedCase<C>[] {
	const nameOf = options.name ?? defaultName;
	const rows = cases.map((item) => {
		const name = nameOf(item);
		// Own members only: a case named `constructor` is not skipped by `{}`'s prototype.
		const skip =
			options.skip !== undefined && Object.hasOwn(options.skip, name)
				? options.skip[name]
				: options.skipWhen?.(item);
		return { name, title: skip === undefined ? name : `${name} (${skip})`, case: item, skip };
	});
	const names = new Set(rows.map((row) => row.name));
	const stale = Object.keys(options.skip ?? {}).filter((name) => !names.has(name));
	if (stale.length > 0) {
		throw new Error(
			`skipped vector cases no longer in the file: ${stale.map((name) => JSON.stringify(name)).join(', ')}`
		);
	}
	return rows;
}

/**
 * A section's cases as `it.each` rows, `[name, case]`, for a section this language runs whole:
 * `it.each(caseRows(cases))('%s', (name, item) => ...)`.
 */
export function caseRows<C>(
	cases: readonly C[],
	options: Pick<NamedCaseOptions<C>, 'name'> = {}
): Array<readonly [string, C]> {
	return namedCases(cases, options).map((row) => [row.name, row.case] as const);
}

/** The generic members of a case's expected `CommandResult`. */
export interface ExpectedResult {
	success?: boolean;
	/** The error code; it implies `success: false`. */
	code?: string;
	data?: unknown;
	/** The error's `retryable`. */
	retryable?: boolean;
}

export interface ExpectResultOptions {
	/**
	 * How `data` is compared: `subset` (the default) lets the result carry members the case does
	 * not name, `equal` does not.
	 */
	data?: 'subset' | 'equal';
	/** Named in each failure, for a case that checks several results. */
	label?: string;
}

/** Checks the members `expected` names, and only those, against a `CommandResult`. */
export function expectResult(
	actual: unknown,
	expected: ExpectedResult,
	options: ExpectResultOptions = {}
): void {
	const result = actual as {
		success?: unknown;
		data?: unknown;
		error?: { code?: unknown; retryable?: unknown };
	};
	const label = options.label;
	const success = expected.success ?? (expected.code !== undefined ? false : undefined);
	if (success !== undefined) expect(result.success, label).toBe(success);
	if (expected.code !== undefined) expect(result.error?.code, label).toBe(expected.code);
	if (expected.retryable !== undefined) {
		expect(result.error?.retryable, label).toBe(expected.retryable);
	}
	if (expected.data !== undefined) {
		// A subset of a primitive is the primitive itself.
		if (options.data === 'equal' || typeof expected.data !== 'object' || expected.data === null) {
			expect(result.data, label).toEqual(expected.data);
		} else expect(result.data, label).toMatchObject(expected.data as object);
	}
}

interface ProfileSetup {
	file: string;
	profile: string;
	remove?: string[];
	removeNames?: Array<{ from: string; listedIn: string }>;
}

interface PartRecord {
	file: string;
	sections?: Record<string, string>;
	entries?: Array<{ path: string; key: string; owners: Record<string, string[]> }>;
}

interface Registry {
	profileSetup?: ProfileSetup[];
	parts?: PartRecord[];
}

type Slot = [parent: Record<string, unknown> | unknown[], key: string | number];

/**
 * The slots a path picks: segments split by `/`, where `name[*]` walks every element of array
 * `name` and `name[key=value]` the element whose `key` is `value`. Only slots that exist.
 */
function select(json: unknown, path: string): Slot[] {
	let nodes: unknown[] = [json];
	let picked: Slot[] = [];
	for (const segment of path.split('/')) {
		const match = /^([^[\]]+)(?:\[(\*|[^=\]]+=[^\]]+)\])?$/.exec(segment);
		const name = match?.[1];
		if (name === undefined) return [];
		const selector = match?.[2];
		const next: unknown[] = [];
		picked = [];
		for (const node of nodes) {
			if (node === null || typeof node !== 'object' || !Object.hasOwn(node, name)) continue;
			const parent = node as Record<string, unknown>;
			const value = parent[name];
			if (selector === undefined) {
				picked.push([parent, name]);
				next.push(value);
			} else if (Array.isArray(value)) {
				const [key, wanted] = selector === '*' ? [] : selector.split('=');
				value.forEach((item, index) => {
					if (key === undefined || String((item as Record<string, unknown>)?.[key]) === wanted) {
						picked.push([value, index]);
						next.push(item);
					}
				});
			}
		}
		nodes = next;
	}
	return picked;
}

function removeSlots(slots: Slot[]): void {
	// Array slots go last first, so earlier indexes stay valid.
	for (const [parent, key] of [...slots].reverse()) {
		if (Array.isArray(parent)) parent.splice(key as number, 1);
		else delete parent[key as string];
	}
}

/**
 * A vector file as an implementation that claims only `profiles` runs it (#2904, `spec/registry.md`,
 * "Running the core alone"): the setup `registry.json`'s `profileSetup` gives to a profile it does
 * not claim is left out, and so are the sections and entries `parts` gives to such a profile.
 * With no profiles, this is the core alone. The file on disk is not changed.
 */
// biome-ignore lint/suspicious/noExplicitAny: vector JSON is read loosely unless the caller types it
export function loadVectorsFor<T = any>(name: string, profiles: readonly string[] = []): T {
	const fileName = name.endsWith('.json') ? name : `${name}.json`;
	const file = `spec/vectors/${fileName}`;
	const json = loadVectors<Record<string, unknown>>(fileName);
	const registry = loadSpec<Registry>('registry.json');
	const claimed = (owner: string) => owner === 'core' || profiles.includes(owner);

	for (const setup of registry.profileSetup ?? []) {
		if (setup.file !== file || claimed(setup.profile)) continue;
		for (const rule of setup.removeNames ?? []) {
			const names = new Set(json[rule.listedIn] as string[]);
			for (const [parent, key] of select(json, rule.from)) {
				const list = (parent as Record<string | number, unknown>)[key] as unknown[];
				(parent as Record<string | number, unknown>)[key] = list.filter(
					(item) => !names.has(item as string)
				);
			}
		}
		for (const path of setup.remove ?? []) removeSlots(select(json, path));
	}

	const records = (registry.parts ?? []).filter((part) => part.file === file);
	// Deeper entries first, so an entry inside an item another rule removes is still found.
	const rules = records
		.flatMap((part) => part.entries ?? [])
		.sort((a, b) => b.path.split('/').length - a.path.split('/').length);
	for (const rule of rules) {
		const dropped = new Set(
			Object.entries(rule.owners)
				.filter(([owner]) => !claimed(owner))
				.flatMap(([, list]) => list)
		);
		for (const [parent, key] of select(json, rule.path)) {
			const list = (parent as Record<string | number, unknown>)[key];
			if (!Array.isArray(list)) continue;
			(parent as Record<string | number, unknown>)[key] = list.filter(
				(item) => !dropped.has(String((item as Record<string, unknown>)?.[rule.key]))
			);
		}
	}
	for (const part of records) {
		for (const [section, owner] of Object.entries(part.sections ?? {})) {
			if (!claimed(owner)) delete json[section];
		}
	}
	return json as T;
}
