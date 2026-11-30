/**
 * Saved copies with no browser (`spec.md` §5.2–§5.3): where a copy lives, its `revision` and
 * `fingerprint`, the external tokens and custom elements it uses, and loading the committed
 * copies beside each local pattern file.
 *
 * The fingerprint defined here is the one contract B5 Slice 2 (#2823) compares: a packed copy
 * record carries the source record's `fingerprint` unchanged, and `specimen-pack-check
 * { fingerprintsOnly: true }` recomputes it with `copyFingerprint` over the same manifests.
 */
import { existsSync, statSync } from 'node:fs';
import { readdir, readFile, realpath } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { LoadedConfig } from './config.js';
import { readManifest } from './manifest.js';
import { canonicalJson, packDigest } from './pack.js';
import { PACK_PATTERNS } from './pack-schema.js';
import type { CopySourceRecord } from './pattern-save-types.js';
import type { LoadedPatterns, PatternProblem } from './patterns.js';
import type { ComponentSchema } from './plugin.js';
import type { SpecimenEntry } from './types.js';

/** The directory beside `pattern.json` that holds a pattern's saved copies. */
export const COPIES_DIRECTORY = 'copies';
/** Where a remount screenshot goes, relative to the bench root. */
export const COPY_SCREENSHOTS_DIRECTORY = '.specimen/copies';

/** One committed copy: its source record and the markup and styles it points to. */
export interface LoadedCopy {
	record: CopySourceRecord;
	html: string;
	css: string;
	/** Absolute paths. */
	files: { json: string; html: string; css: string };
	/** The owning local pattern file, absolute. */
	patternFile: string;
	/**
	 * Whether `<name>.html` and `<name>.css` still hash to the record's `revision`. An edited copy
	 * is not what its status vouches for until it is verified again, so it runs no gates.
	 */
	current: boolean;
}

/** Where a copy's three files live, beside its pattern file. */
export function copyFiles(patternFile: string, name: string): LoadedCopy['files'] {
	const dir = join(dirname(patternFile), COPIES_DIRECTORY);
	return {
		json: join(dir, `${name}.json`),
		html: join(dir, `${name}.html`),
		css: join(dir, `${name}.css`),
	};
}

/** A path relative to the bench root with forward slashes, as results report files. */
export function rootRelative(root: string, file: string): string {
	const rel = relative(root, file);
	return (isAbsolute(rel) ? file : rel).split(sep).join('/');
}

/**
 * `sha256:` over `canonicalJson({ html, css })` alone (`spec.md` §5.3): never the fingerprint,
 * tokens, change note, origin, lifecycle or keep bases, so a manifest-only change keeps it.
 */
export function copyRevision(html: string, css: string): string {
	return packDigest(canonicalJson({ html, css }));
}

/** What a fingerprint says of one tag the copy uses. */
export type FingerprintEntry =
	| {
			tag: string;
			manifest: {
				attributes: { name: string; type?: string }[];
				slots: string[];
				events: string[];
				cssProperties: string[];
				form: boolean;
			};
	  }
	| { tag: string; local: true };

/** Every tag a copy may keep, with what its fingerprint says of it. */
export type CopyManifests = Map<string, FingerprintEntry>;

const byCodeUnit = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0);
const sortedUnique = (values: Iterable<string>) => [...new Set(values)].sort(byCodeUnit);

/** A manifest entry from a component schema and whether its declaration is form-associated. */
export function fingerprintEntryOf(schema: ComponentSchema, form: boolean): FingerprintEntry {
	const attributes = new Map<string, string | undefined>();
	for (const property of schema.properties)
		if (property.attribute) attributes.set(property.attribute, property.type);
	for (const attribute of schema.attributes) attributes.set(attribute.name, attribute.type);
	return {
		tag: schema.tag,
		manifest: {
			attributes: [...attributes.keys()].sort(byCodeUnit).map((name) => {
				const type = attributes.get(name);
				return type === undefined ? { name } : { name, type };
			}),
			slots: sortedUnique(schema.slots.map((slot) => slot.name)),
			events: sortedUnique(schema.events.map((event) => event.name)),
			cssProperties: sortedUnique(schema.cssProperties.map((property) => property.name)),
			form,
		},
	};
}

/**
 * `sha256:` over `canonicalJson(entries)` for the tags a copy uses, sorted by tag (`spec.md`
 * §5.3). A tag no manifest or local list declares contributes nothing: it was stripped.
 */
export function copyFingerprint(
	tags: readonly string[],
	manifests: ReadonlyMap<string, FingerprintEntry>
): string {
	const entries = sortedUnique(tags).flatMap((tag) => {
		const entry = manifests.get(tag);
		return entry ? [entry] : [];
	});
	return packDigest(canonicalJson(entries));
}

// A comment as the HTML tokenizer ends one (`-->`, `--!>`, the abrupt `<!-->` and `<!--->`, or
// the end of the input when unclosed), or a start tag's name. One pass, left to right, so a tag
// inside a comment is not counted and a comment never glues the text around it into a tag.
const COMMENT_OR_START_TAG = /<!--(?:-?>|[\s\S]*?(?:--!?>|$))|<([a-zA-Z][^\s/>]*)/g;

/**
 * The start tags of markup in document order, lowercased, skipping comments as the HTML
 * tokenizer ends them; an unclosed comment runs to the end of the input, as it does there. Only
 * comments are modelled: a `<` inside an attribute value or the raw text of `<style>`, `<script>`
 * and the like still reads as a tag, so where the browser's own parse is at hand, read that.
 */
export function startTagNames(html: string): string[] {
	return [...html.matchAll(COMMENT_OR_START_TAG)].flatMap((match) =>
		match[1] === undefined ? [] : [match[1].toLowerCase()]
	);
}

/** Sorted unique custom element tags (names with a hyphen) among element tags. */
export function customTagsOf(tags: readonly string[]): string[] {
	return sortedUnique(
		tags
			.map((tag) => tag.toLowerCase())
			.filter((tag) => tag.includes('-') && PACK_PATTERNS.tag.test(tag))
	);
}

/** Sorted unique custom element tags used in markup, read with `startTagNames`. */
export function customElementTags(html: string): string[] {
	return customTagsOf(startTagNames(html));
}

const VAR_REFERENCE = /var\(\s*(--[A-Za-z0-9_-]+)/g;
const STYLE_ATTRIBUTE = /\sstyle\s*=\s*("([^"]*)"|'([^']*)')/g;
const DEFINED_PROPERTY = /(?:^|[{;\s])(--[A-Za-z0-9_-]+)\s*:/g;

/**
 * External custom properties: every `var(--name)` in the saved CSS and inline `style` attributes
 * whose `--name` the saved CSS does not define, sorted by code unit (Adjustment P0-5).
 */
export function externalTokens(html: string, css: string): string[] {
	const inline = [...html.matchAll(STYLE_ATTRIBUTE)].map((match) => match[2] ?? match[3] ?? '');
	const referenced = [css, ...inline].flatMap((text) =>
		[...text.matchAll(VAR_REFERENCE)].map((match) => match[1] as string)
	);
	const defined = new Set([...css.matchAll(DEFINED_PROPERTY)].map((match) => match[1] as string));
	return sortedUnique(referenced.filter((name) => !defined.has(name)));
}

/** Raw custom elements manifest declarations that say they are form-associated. */
function formAssociatedTags(manifest: unknown): Set<string> {
	const tags = new Set<string>();
	const modules = (manifest as { modules?: unknown[] } | null)?.modules;
	if (!Array.isArray(modules)) return tags;
	for (const module of modules) {
		for (const declaration of (module as { declarations?: unknown[] }).declarations ?? []) {
			const item = declaration as {
				tagName?: string;
				formAssociated?: unknown;
				members?: { name?: string; static?: boolean }[];
			};
			if (!item.tagName) continue;
			if (
				item.formAssociated === true ||
				(item.members ?? []).some((member) => member.name === 'formAssociated' && member.static)
			)
				tags.add(item.tagName);
		}
	}
	return tags;
}

function entriesFromManifest(text: string, into: Map<string, FingerprintEntry>): void {
	const raw = JSON.parse(text) as unknown;
	const form = formAssociatedTags(raw);
	for (const [tag, schema] of readManifest(raw))
		if (!into.has(tag)) into.set(tag, fingerprintEntryOf(schema, form.has(tag)));
}

/** The parts of a pack component record a fingerprint reads. */
export interface FingerprintRecordSource {
	tag?: string;
	api?: {
		attributes?: { name: string; type?: string }[];
		slots?: { name: string }[];
		events?: { name: string }[];
		cssProperties?: { name: string }[];
		form?: { associated?: boolean };
	};
}

/** A manifest entry from a pack component record: the same fields a manifest contributes. */
export function fingerprintEntryOfRecord(
	record: FingerprintRecordSource & { tag: string }
): FingerprintEntry {
	const api = record.api ?? {};
	return {
		tag: record.tag,
		manifest: {
			attributes: [...(api.attributes ?? [])]
				.sort((left, right) => byCodeUnit(left.name, right.name))
				.map((item) =>
					item.type === undefined ? { name: item.name } : { name: item.name, type: item.type }
				),
			slots: sortedUnique((api.slots ?? []).map((item) => item.name)),
			events: sortedUnique((api.events ?? []).map((item) => item.name)),
			cssProperties: sortedUnique((api.cssProperties ?? []).map((item) => item.name)),
			form: api.form?.associated === true,
		},
	};
}

/** Component records of an exported or committed pack root, as manifest entries. */
async function entriesFromPack(root: string, into: Map<string, FingerprintEntry>): Promise<void> {
	const data = join(root, 'data');
	const libraries = await readdir(data, { withFileTypes: true }).catch(() => []);
	for (const library of libraries) {
		if (!library.isDirectory()) continue;
		const components = join(data, library.name, 'components');
		const files = await readdir(components).catch(() => [] as string[]);
		for (const file of files.filter((item) => item.endsWith('.json')).sort()) {
			const record = JSON.parse(
				await readFile(join(components, file), 'utf8')
			) as FingerprintRecordSource;
			if (!record.tag || into.has(record.tag)) continue;
			into.set(record.tag, fingerprintEntryOfRecord({ ...record, tag: record.tag }));
		}
	}
}

/** Resolve a dependency path or package specifier from the configuration directory. */
function resolveDependency(configFile: string, value: string): string {
	const base = dirname(configFile);
	const local = resolve(base, value);
	if (existsSync(local)) return local;
	const require = createRequire(join(base, 'package.json'));
	try {
		return dirname(require.resolve(`${value}/package.json`));
	} catch {
		return require.resolve(value);
	}
}

/**
 * Every tag a copy may keep, with its fingerprint entry: the bench's own manifest, then each
 * `pack.dependencies` manifest or pack root, then `pack.localElements` (`spec.md` §5.3). The
 * first source that declares a tag wins.
 */
export async function copyManifests(config: LoadedConfig): Promise<CopyManifests> {
	const entries = new Map<string, FingerprintEntry>();
	if (config.manifestFile)
		entriesFromManifest(await readFile(config.manifestFile, 'utf8'), entries);
	const pack = config.config.pack;
	for (const dependency of pack?.dependencies ?? []) {
		const path = resolveDependency(config.file, dependency);
		if (statSync(path).isDirectory()) {
			const manifest = join(path, 'custom-elements.json');
			if (existsSync(join(path, 'data'))) await entriesFromPack(path, entries);
			else if (existsSync(manifest)) entriesFromManifest(await readFile(manifest, 'utf8'), entries);
			else
				throw new Error(
					`pack.dependencies '${dependency}' is neither a custom elements manifest nor a pack root with data/.`
				);
		} else {
			entriesFromManifest(await readFile(path, 'utf8'), entries);
		}
	}
	const local = pack?.localElements;
	if (local?.manifest)
		entriesFromManifest(
			await readFile(resolve(dirname(config.file), local.manifest), 'utf8'),
			entries
		);
	for (const tag of local?.tags ?? [])
		if (!entries.has(tag)) entries.set(tag, { tag, local: true });
	return entries;
}

/** The theme stylesheet's text, when `pack.themeStylesheet` resolves to a readable CSS file. */
export async function themeStylesheetText(
	configFile: string,
	value: string | undefined
): Promise<string | null> {
	if (!value) return null;
	const base = dirname(configFile);
	let path = resolve(base, value);
	if (!existsSync(path)) {
		try {
			path = createRequire(join(base, 'package.json')).resolve(value);
		} catch {
			return null;
		}
	}
	return readFile(path, 'utf8').catch(() => null);
}

/** The markup a copy remounts: its theme, its styles, then its light DOM. */
export function copyRemountMarkup(html: string, css: string, theme: string | null): string {
	const style = (text: string, kind: string) =>
		text ? `<style data-specimen-${kind}>${text.replaceAll('</style', '<\\/style')}</style>` : '';
	return `${theme ? style(theme, 'copy-theme') : ''}${style(css, 'copy')}${html}`;
}

/**
 * Load the committed copies beside every local pattern file. A copy whose record fails its
 * schema, names another pattern or file, or lacks its markup is reported and left out.
 */
export async function loadCopies(
	root: string,
	patterns: LoadedPatterns
): Promise<{ copies: LoadedCopy[]; problems: PatternProblem[] }> {
	const { copySourceRecordSchema } = await import('./pattern-save-schema.js');
	const copies: LoadedCopy[] = [];
	const problems: PatternProblem[] = [];
	for (const pattern of patterns.patterns) {
		const patternFile = isAbsolute(pattern.file) ? pattern.file : resolve(root, pattern.file);
		const dir = join(dirname(patternFile), COPIES_DIRECTORY);
		const names = await readdir(dir).catch(() => [] as string[]);
		for (const entry of names.filter((item) => item.endsWith('.json')).sort()) {
			const name = entry.slice(0, -'.json'.length);
			const files = copyFiles(patternFile, name);
			const file = `./${rootRelative(root, files.json)}`;
			const problem = (code: PatternProblem['code'], message: string) =>
				problems.push({ severity: 'error', code, message, file });
			let raw: unknown;
			try {
				raw = JSON.parse(await readFile(files.json, 'utf8'));
			} catch (error) {
				problem('PATTERN_JSON_INVALID', `Copy record is not JSON: ${(error as Error).message}`);
				continue;
			}
			const parsed = copySourceRecordSchema.safeParse(raw);
			if (!parsed.success) {
				problem(
					'PATTERN_SCHEMA_INVALID',
					`Copy record does not match the copy source record: ${parsed.error.issues
						.map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
						.join('; ')}`
				);
				continue;
			}
			const record = parsed.data as CopySourceRecord;
			if (record.pattern !== pattern.pattern || record.name !== name) {
				problem(
					'PATTERN_SCHEMA_INVALID',
					`Copy record names ${record.pattern}/${record.name} but lives at ${pattern.pattern}/${name}.`
				);
				continue;
			}
			let html: string;
			let css: string;
			try {
				[html, css] = await Promise.all([
					readFile(await realpath(files.html), 'utf8'),
					readFile(await realpath(files.css), 'utf8'),
				]);
			} catch {
				problem(
					'PATTERN_UNREADABLE',
					`Copy ${record.pattern}/${name} lacks its .html or .css file.`
				);
				continue;
			}
			const current = copyRevision(html, css) === record.revision;
			if (!current)
				problems.push({
					severity: 'warning',
					code: 'COPY_REVISION_STALE',
					message: `Copy ${record.pattern}/${name} was edited after it was verified; its gates do not run until it is verified again`,
					file,
					field: 'revision',
				});
			copies.push({ record, html, css, files, patternFile, current });
		}
	}
	return { copies, problems };
}

/**
 * Load the committed copies onto `patterns` and check what static validation can: a named setup
 * the pattern declares, an origin specimen that still exists, and gate case ids nothing else has.
 * `taken` holds the specimen, story and setup gate case ids.
 */
export async function attachCopies(
	root: string,
	patterns: LoadedPatterns,
	entries: readonly SpecimenEntry[],
	taken: ReadonlySet<string>
): Promise<void> {
	const { copies, problems } = await loadCopies(root, patterns);
	patterns.copies = copies;
	patterns.problems.push(...problems);
	const ids = new Set(taken);
	for (const copy of copies) {
		const { record } = copy;
		const file = `./${rootRelative(root, copy.files.json)}`;
		const owner = patterns.patterns.find((item) => item.pattern === record.pattern);
		if (record.setup === undefined || !owner) continue;
		if (!owner.setups?.[record.setup]) {
			patterns.problems.push({
				severity: 'error',
				code: 'SETUP_UNKNOWN',
				message: `Copy ${record.pattern}/${record.name} names setup '${record.setup}', which ${record.pattern} does not declare`,
				file,
				field: 'setup',
			});
			continue;
		}
		if (
			record.status === 'complete' &&
			!entries.some((entry) => entry.id === record.origin.id && !entry.job)
		)
			patterns.problems.push({
				severity: 'warning',
				code: 'COPY_ORIGIN_UNKNOWN',
				message: `Copy ${record.pattern}/${record.name} was captured from '${record.origin.id}', which is no longer a specimen, so its gates cannot run`,
				file,
				field: 'origin.id',
			});
		if (record.status !== 'complete' || !copy.current) continue;
		for (const [gateKey, gate] of Object.entries(owner.gates ?? {})) {
			if (gate.setup !== record.setup) continue;
			const id = `${record.pattern}--${record.name}--gate--${gateKey}`;
			if (ids.has(id))
				patterns.problems.push({
					severity: 'error',
					code: 'DUPLICATE_ID',
					message: `Copy ${record.pattern}/${record.name}: synthesized gate case id '${id}' collides with an existing specimen, story or gate case id`,
					file,
					field: 'setup',
				});
			ids.add(id);
		}
	}
}
