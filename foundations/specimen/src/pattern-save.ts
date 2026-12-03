/**
 * `specimen-pattern-save` (`spec.md` §5.1): save a working region as a pattern's copy, verify an
 * edited copy in place, or refresh the copies a manifest change made stale.
 *
 * A region is saved `complete` only when nothing was stripped from it, it remounts on its own with
 * the same elements, roles, states and boxes (within 2 px), and the remount logged no console or
 * page error. Anything else is saved `draft`, which never enters a pack.
 */
import { existsSync } from 'node:fs';
import { mkdir, readFile } from 'node:fs/promises';
import { dirname, relative, resolve, sep } from 'node:path';
import type { LoadedConfig } from './config.js';
import type { SpecimenHostError } from './host.js';
import { canonicalJson } from './pack.js';
import { exampleMarkup } from './pack-run.js';
import { PACK_TEXT_LIMITS } from './pack-schema.js';
import {
	COPY_SCREENSHOTS_DIRECTORY,
	type CopyManifests,
	copyFiles,
	copyFingerprint,
	copyManifests,
	copyRemountMarkup,
	copyRevision,
	customTagsOf,
	externalTokens,
	rootRelative,
	startTagNames,
	themeStylesheetText,
} from './pattern-copies.js';
import type {
	CopyOrigin,
	CopyRenderRequest,
	CopyRenderResult,
	CopySourceRecord,
	PatternBatchPreviewEntry,
	PatternBatchRefreshResult,
	PatternSaveRequest,
	PatternSaveResult,
	RegionExtract,
	StrippedItem,
} from './pattern-save-types.js';
import type { PatternFile, PatternStatus } from './pattern-types.js';
import { DEFAULT_PATTERNS_DIRECTORY } from './patterns.js';
import {
	diffRecordedDigests,
	nearestSpecimenIds,
	normalizePointContextInput,
	pointError,
	readPointFile,
	specimenNotFoundError,
} from './point.js';
import { assertRealContained, writeFileAtomic } from './sets.js';
import type { ElementObservation } from './types.js';

/** What a save needs of the bench: its configuration and one render at a time. */
export interface PatternSaveHost {
	config: LoadedConfig;
	render(request: CopyRenderRequest): Promise<CopyRenderResult>;
}

/** Box differences up to this many CSS pixels are the same box (`spec.md` §5.1 rule 5). */
const BOX_TOLERANCE = 2;
/** The most remount differences a result lists. */
const MAX_DIFFERENCES = 20;
const GUIDANCE_SECTIONS = ['summary', 'useWhen', 'avoidWhen', 'keep', 'customize'] as const;

function saveError(
	code: string,
	message: string,
	suggestion?: string,
	details?: Record<string, unknown>
): SpecimenHostError {
	const error: SpecimenHostError = new Error(message);
	error.code = code;
	if (suggestion !== undefined) error.suggestion = suggestion;
	if (details !== undefined) error.details = details;
	return error;
}

async function parseRequest(raw: unknown): Promise<PatternSaveRequest> {
	const { patternSaveRequestSchema } = await import('./pattern-save-schema.js');
	const parsed = patternSaveRequestSchema.safeParse(raw ?? {});
	if (parsed.success) return parsed.data as PatternSaveRequest;
	throw saveError(
		'VALIDATION_ERROR',
		`Invalid specimen-pattern-save request: ${parsed.error.issues
			.map((issue) => `${issue.path.join('.') || '(request)'}: ${issue.message}`)
			.join('; ')}`,
		'Use one mode: id + target (or point) to capture, replace: true alone to re-verify in place, or refreshStale: true.'
	);
}

/** The local pattern a copy belongs to, or `PATTERN_UNKNOWN` naming the nearest ones. */
function localPattern(config: LoadedConfig, pattern: string) {
	return config.patterns?.patterns.find((item) => item.pattern === pattern);
}

function patternUnknown(config: LoadedConfig, pattern: string): SpecimenHostError {
	const known = (config.patterns?.patterns ?? []).map((item) => item.pattern);
	const nearest = known.length ? nearestSpecimenIds(pattern, known, 3) : [];
	return saveError(
		'PATTERN_UNKNOWN',
		`No local pattern '${pattern}' in ${DEFAULT_PATTERNS_DIRECTORY}/.`,
		nearest.length
			? `Use one of the nearest local patterns in ${DEFAULT_PATTERNS_DIRECTORY}/ (${nearest.join(', ')}), or pass createPattern: true to start a new pattern.`
			: `Pass createPattern: true to start a new pattern in ${DEFAULT_PATTERNS_DIRECTORY}/.`,
		{ pattern, nearest }
	);
}

/** Convert one `patterns` glob segment dialect (`*`, `**`, `?`, `{a,b}`) to a regular expression. */
function globRegExp(glob: string): RegExp {
	let source = '';
	const segments = glob.replaceAll('\\', '/').replace(/^\.\//, '').split('/');
	segments.forEach((segment, index) => {
		const last = index === segments.length - 1;
		if (segment === '**') {
			source += last ? '.*' : '(?:[^/]+/)*';
			return;
		}
		source += segment
			.replace(/[.+^$()|[\]\\]/g, '\\$&')
			.replaceAll('*', '[^/]*')
			.replaceAll('?', '[^/]')
			.replace(/\{([^{}]*)\}/g, (_, list: string) => `(?:${list.split(',').join('|')})`);
		if (!last) source += '/';
	});
	return new RegExp(`^${source}$`);
}

/** Whether a new pattern file at `file` is one the bench's `patterns` globs would find. */
function patternFileVisible(config: LoadedConfig, file: string): boolean {
	const globs = config.config.patterns;
	if (globs === undefined) return true;
	const rel = relative(dirname(config.file), file).split(sep).join('/');
	return globs.some((glob) => globRegExp(glob).test(rel));
}

function guidanceGaps(pattern: PatternFile | undefined): PatternSaveResult['gaps'] {
	return GUIDANCE_SECTIONS.filter((section) => {
		const value = pattern?.[section];
		return value === undefined || (Array.isArray(value) && value.length === 0) || value === '';
	});
}

/**
 * The copy record on disk, or `undefined` when there is none. A record that is there but does
 * not parse is refused: nothing could say whether saving over it demotes a complete copy.
 */
async function readExisting(
	root: string,
	files: { json: string }
): Promise<CopySourceRecord | undefined> {
	if (!existsSync(files.json)) return undefined;
	const { copySourceRecordSchema } = await import('./pattern-save-schema.js');
	let problem: string;
	try {
		const parsed = copySourceRecordSchema.safeParse(JSON.parse(await readFile(files.json, 'utf8')));
		if (parsed.success) return parsed.data as CopySourceRecord;
		problem = parsed.error.issues
			.map((issue) => `${issue.path.join('.') || '(record)'}: ${issue.message}`)
			.join('; ');
	} catch (error) {
		problem = (error as Error).message;
	}
	throw saveError(
		'COPY_RECORD_INVALID',
		`${rootRelative(root, files.json)} is not a valid copy source record (${problem}).`,
		'Fix the record by hand (specimen-validate names the problem), or delete the copy files and capture the region again.',
		{ file: rootRelative(root, files.json) }
	);
}

/** The host element of a ref inside a shadow root (Pointing §4.1 host-climb). */
export function climbToHost(ref: string): string {
	const shadow = ref.indexOf('/shadow/');
	return shadow < 0 ? ref : ref.slice(0, shadow);
}

/** Elements at or under `ref`, keyed by their ref relative to it. */
function relativeElements(
	elements: readonly ElementObservation[],
	ref: string
): Map<string, ElementObservation> {
	const out = new Map<string, ElementObservation>();
	for (const element of elements) {
		if (element.ref === ref) out.set('', element);
		else if (element.ref.startsWith(`${ref}/`)) out.set(element.ref.slice(ref.length), element);
	}
	return out;
}

const near = (left: number, right: number) => Math.abs(left - right) <= BOX_TOLERANCE;

/**
 * The configured theme stylesheet, when the copy needs it: its own styles name external properties,
 * or it holds custom elements, whose shadow styles read the theme where no saved CSS shows it.
 */
export function copyTheme(
	configured: string | undefined,
	tokens: readonly string[],
	dependencies: readonly string[]
): string | undefined {
	return tokens.length > 0 || dependencies.length > 0 ? configured : undefined;
}

/** What kind of thing differs on remount: shape and geometry, or state the markup cannot hold. */
export type RemountDifferenceKind = 'structure' | 'a11y' | 'state' | 'attributes' | 'text' | 'box';

// Attributes naming another element by id: a component that numbers ids from a counter gives
// other numbers on a page with fewer elements before it, which says nothing about the region.
const ID_REFERENCES = new Set([
	'id',
	'for',
	'form',
	'list',
	'headers',
	'aria-activedescendant',
	'aria-controls',
	'aria-describedby',
	'aria-details',
	'aria-errormessage',
	'aria-flowto',
	'aria-labelledby',
	'aria-owns',
]);

function comparableAttributes(element: ElementObservation): string {
	return JSON.stringify(
		Object.entries(element.attributes)
			.filter(([name]) => !ID_REFERENCES.has(name) && !/^on[a-z]+$/.test(name))
			.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
	);
}

function comparableState(element: ElementObservation): string {
	return JSON.stringify(
		Object.entries(element.state)
			.filter(([name]) => name !== 'focused')
			.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
	);
}

/**
 * What differs between the region as captured and as remounted alone (`spec.md` §5.1 rule 5):
 * elements, roles and ARIA states, element state (values, checked, slotted content), attributes
 * other than id references, each element's own text, and boxes beyond 2 px relative to the
 * region root. Elements under a removed ref are left out; they are already reported as stripped.
 */
export function compareRemount(
	original: Map<string, ElementObservation>,
	remounted: Map<string, ElementObservation>,
	removed: readonly string[],
	texts: { before: Record<string, string>; after: Record<string, string> } = {
		before: {},
		after: {},
	}
): { differences: string[]; differing: { rel: string; kind: RemountDifferenceKind }[] } {
	const gone = (rel: string) => removed.some((item) => rel === item || rel.startsWith(`${item}/`));
	const originRoot = original.get('');
	const remountRoot = remounted.get('');
	const differences: string[] = [];
	const differing: { rel: string; kind: RemountDifferenceKind }[] = [];
	const differ = (rel: string, kind: RemountDifferenceKind, what: string) => {
		differing.push({ rel, kind });
		differences.push(`${rel || '(region root)'}: ${what}`);
	};
	// Nothing observed is nothing verified: a region the capture did not see is never the same.
	if (!originRoot) differ('', 'structure', 'the region was not observed when captured');
	for (const [rel, before] of original) {
		if (gone(rel)) continue;
		const after = remounted.get(rel);
		if (!after) {
			differ(rel, 'structure', `<${before.tag}> is missing when remounted`);
			continue;
		}
		if (after.tag !== before.tag) {
			differ(rel, 'structure', `<${before.tag}> became <${after.tag}>`);
			continue;
		}
		const a = before.accessibility;
		const b = after.accessibility;
		if ((a?.role ?? null) !== (b?.role ?? null) || (a?.name ?? null) !== (b?.name ?? null))
			differ(
				rel,
				'a11y',
				`role/name ${a ? `${a.role} "${a.name}"` : 'none'} became ${b ? `${b.role} "${b.name}"` : 'none'}`
			);
		else if (JSON.stringify(a?.states ?? {}) !== JSON.stringify(b?.states ?? {}))
			differ(
				rel,
				'a11y',
				`ARIA states ${JSON.stringify(a?.states ?? {})} became ${JSON.stringify(b?.states ?? {})}`
			);
		if (comparableState(before) !== comparableState(after))
			differ(rel, 'state', `state ${comparableState(before)} became ${comparableState(after)}`);
		if (comparableAttributes(before) !== comparableAttributes(after))
			differ(rel, 'attributes', 'its attributes differ when remounted');
		if ((texts.before[rel] ?? '') !== (texts.after[rel] ?? ''))
			differ(rel, 'text', `text "${texts.before[rel] ?? ''}" became "${texts.after[rel] ?? ''}"`);
		const x0 = originRoot?.box.x ?? 0;
		const y0 = originRoot?.box.y ?? 0;
		const x1 = remountRoot?.box.x ?? 0;
		const y1 = remountRoot?.box.y ?? 0;
		const p = before.box;
		const q = after.box;
		// A slot or a closed dialog has no box: what it reports is 0x0 at the page's origin, wherever the
		// region is, so there is no place to compare. A 0x0 element placed elsewhere can still paint there.
		const placed = [p, q].some((box) => box.x || box.y || box.width || box.height);
		if (
			placed &&
			(!near(p.width, q.width) ||
				!near(p.height, q.height) ||
				!near(p.x - x0, q.x - x1) ||
				!near(p.y - y0, q.y - y1))
		)
			differ(
				rel,
				'box',
				`box ${Math.round(p.width)}x${Math.round(p.height)} became ${Math.round(q.width)}x${Math.round(q.height)}`
			);
	}
	for (const [rel, after] of remounted)
		if (!original.has(rel)) differ(rel, 'structure', `<${after.tag}> appears only when remounted`);
	return { differences, differing };
}

/**
 * The width the region took in its page, margins included, as the remount's container: a block
 * fills whatever holds it, and a story's padded canvas or a page's column is not the copy's to
 * reproduce. Absent when the region was not observed.
 */
export function regionContainer(
	elements: readonly ElementObservation[],
	ref: string
): { container?: { width: number } } {
	const root = elements.find((element) => element.ref === ref);
	if (!root) return {};
	const px = (value: string | undefined) => Number.parseFloat(value ?? '') || 0;
	const width = Math.round(
		root.box.width + px(root.styles['margin-left']) + px(root.styles['margin-right'])
	);
	return width > 0 ? { container: { width: Math.min(width, 8192) } } : {};
}

/**
 * Where page code set state the markup cannot carry: the custom element hosts whose subtree
 * differs on remount, and plain elements whose own state, attributes or text differ.
 */
export function boundDataHosts(
	differing: readonly { rel: string; kind: RemountDifferenceKind }[]
): string[] {
	const hosts = new Set<string>();
	for (const { rel, kind } of differing) {
		const segments = rel.split('/');
		let host: string | undefined;
		for (let index = segments.length; index > 0; index--) {
			const segment = segments[index - 1] as string;
			if (segment !== 'shadow' && segment.slice(0, segment.lastIndexOf(':')).includes('-')) {
				host = segments.slice(0, index).join('/');
				break;
			}
		}
		if (host === undefined && (kind === 'state' || kind === 'attributes' || kind === 'text'))
			host = rel;
		if (host !== undefined) hosts.add(host);
	}
	return [...hosts].sort();
}

/** Handlers bound when captured that the remount did not bind again: the page's, now lost. */
export function lostHandlers(
	before: Record<string, string[]>,
	after: Record<string, string[]>
): { rel: string; kinds: string[] }[] {
	// Counted, not set-compared: a page `click` listener is lost even where the component listens
	// for `click` itself.
	return Object.entries(before)
		.map(([rel, kinds]) => {
			const left = [...(after[rel] ?? [])];
			const lost = kinds.filter((kind) => {
				const index = left.indexOf(kind);
				if (index < 0) return true;
				left.splice(index, 1);
				return false;
			});
			return { rel, kinds: [...new Set(lost)] };
		})
		.filter((item) => item.kinds.length > 0)
		.sort((left, right) => (left.rel < right.rel ? -1 : left.rel > right.rel ? 1 : 0));
}

/**
 * The leaf rules of CSS as `<group preludes> | <selector> | <body>` keys, one per selector part:
 * the shape `region.ts` writes, parsed by braces outside strings.
 */
export function cssRuleKeys(css: string): Set<string> {
	const keys = new Set<string>();
	const walk = (text: string, groups: string) => {
		let depth = 0;
		let start = 0;
		let prelude = '';
		let quote: string | null = null;
		for (let index = 0; index < text.length; index++) {
			const character = text[index] as string;
			if (quote) {
				if (character === '\\') index++;
				else if (character === quote) quote = null;
				continue;
			}
			if (character === '"' || character === "'") quote = character;
			else if (character === ';' && depth === 0) {
				// A statement such as `@layer a, b;` has no rules of its own.
				start = index + 1;
			} else if (character === '{') {
				if (depth === 0) {
					prelude = text.slice(start, index).trim();
					start = index + 1;
				}
				depth++;
			} else if (character === '}') {
				depth--;
				if (depth === 0) {
					const body = text.slice(start, index);
					if (prelude.startsWith('@') && body.includes('{'))
						walk(body, `${groups}${prelude.replace(/\s+/g, ' ')} | `);
					else
						for (const part of prelude.split(','))
							keys.add(`${groups}${part.trim()} | ${body.replace(/\s+/g, ' ').trim()}`);
					start = index + 1;
				}
			}
		}
	};
	walk(css.replace(/\/\*[\s\S]*?\*\//g, ''), '');
	return keys;
}

/** Whether the copy's CSS holds every leaf rule and selector of a page rule. */
function cssCarries(copyKeys: Set<string>, rule: string): boolean {
	return [...cssRuleKeys(rule)].every((key) => copyKeys.has(key));
}

/**
 * What a render says beyond the elements: a page whose roles the host could not read, a custom
 * element left undefined, and rules of the page's own stylesheets that apply to the remounted
 * copy without being in its CSS (which a pack's reader would not have).
 */
function observationDifferences(
	shown: CopyRenderResult,
	remounted: CopyRenderResult,
	css: string
): string[] {
	const out: string[] = [];
	if (!shown.rolesRead || !remounted.rolesRead)
		out.push('The page changed while its roles were read, so roles and states went unchecked.');
	if (remounted.ready === 'elements-undefined')
		out.push('A custom element was still undefined when the copy mounted.');
	// The copy's CSS as the browser parsed it when remounted, not as the file spells it.
	const copyKeys = cssRuleKeys(remounted.region?.ownSheet ?? css);
	const lent = (remounted.region?.rules ?? []).filter((rule) => !cssCarries(copyKeys, rule));
	// A rule of the copy's own that applies to nothing alone matched through the page's markup.
	const live = cssRuleKeys((remounted.region?.own ?? []).join('\n'));
	const dead = remounted.region ? [...copyKeys].filter((key) => !live.has(key)) : [];
	if (dead.length > 0)
		out.push(
			`Rules of the copy that apply to nothing when it stands alone: ${dead
				.map((key) => key.split(' | ').slice(0, -1).join(' '))
				.slice(0, 5)
				.join('; ')}`
		);
	if (lent.length > 0)
		out.push(
			`Page styles the copy does not carry apply to it: ${lent
				.map((rule) => rule.slice(0, rule.indexOf('{')).trim())
				.slice(0, 5)
				.join('; ')}`
		);
	return out;
}

function strippedItems(
	region: RegionExtract,
	boundData: readonly string[],
	handlers: readonly { rel: string; kinds: string[] }[] | null
): StrippedItem[] {
	const items: StrippedItem[] = [];
	if (region.scripts > 0) items.push({ kind: 'script', count: region.scripts });
	// A capture knows which handlers the remount lost; an in-place check sees only inline ones.
	if (handlers && handlers.length > 0)
		items.push({
			kind: 'handler',
			count: handlers.length,
			detail: `Handlers the copy does not bind again: ${handlers
				.map((item) => `${item.kinds.join('/')} at ${item.rel || '(region root)'}`)
				.join(', ')}`,
		});
	else if (!handlers && region.handlers > 0)
		items.push({ kind: 'handler', count: region.handlers });
	if (boundData.length > 0)
		items.push({
			kind: 'bound-data',
			count: boundData.length,
			detail: `State set by page code was lost on remount at ${boundData
				.map((ref) => ref || '(region root)')
				.join(', ')}`,
		});
	if (region.unmanifested.length > 0)
		items.push({
			kind: 'unmanifested-element',
			count: region.unmanifested.length,
			detail: `No manifest, pack.dependencies or pack.localElements admits ${region.unmanifested.join(', ')}`,
		});
	return items;
}

/** The text-limit differences that keep a copy out of the pack. */
function limitDifferences(html: string, css: string): string[] {
	const out: string[] = [];
	const htmlLength = [...html].length;
	const cssLength = [...css].length;
	if (htmlLength === 0) out.push('The copy has no markup.');
	if (htmlLength > PACK_TEXT_LIMITS.copyHtml)
		out.push(
			`The markup is ${htmlLength} characters, over the ${PACK_TEXT_LIMITS.copyHtml} limit.`
		);
	if (cssLength > PACK_TEXT_LIMITS.copyCss)
		out.push(`The styles are ${cssLength} characters, over the ${PACK_TEXT_LIMITS.copyCss} limit.`);
	return out;
}

/** Refuse a path that leaves the bench root, through a symbolic link or otherwise. */
async function containedPaths(root: string, paths: readonly string[]): Promise<void> {
	for (const path of paths) {
		try {
			await assertRealContained(root, path, `${path} is outside the bench root`);
		} catch (error) {
			throw saveError(
				'PATH_OUTSIDE_ROOT',
				`${rootRelative(root, path)} resolves outside the bench root ${root}.`,
				'Keep specimens/patterns/<pattern>/copies/ and .specimen/ inside the bench root, with no symbolic link leading out of it.',
				{ path: rootRelative(root, path), cause: (error as Error).message }
			);
		}
	}
}

const withNewline = (text: string) => (text === '' || text.endsWith('\n') ? text : `${text}\n`);

interface SaveContext {
	host: PatternSaveHost;
	manifests: CopyManifests;
	theme: string | null;
}

/** Fields a save keeps from the copy it replaces unless the request names them (`spec.md` §5.1 rule 6). */
function carried(
	request: PatternSaveRequest,
	existing: CopySourceRecord | undefined,
	name: string
): Pick<CopySourceRecord, 'lifecycle' | 'replacedBy' | 'setup' | 'contexts'> {
	const lifecycle: PatternStatus | undefined = request.lifecycle ?? existing?.lifecycle;
	const replacedBy =
		request.replacedBy ?? (lifecycle === 'deprecated' ? existing?.replacedBy : undefined);
	if (replacedBy !== undefined && lifecycle !== 'deprecated')
		throw saveError(
			'VALIDATION_ERROR',
			'replacedBy is allowed only when the copy is deprecated.',
			"Pass lifecycle: 'deprecated' with replacedBy, or drop replacedBy."
		);
	if (replacedBy === name)
		throw saveError(
			'VALIDATION_ERROR',
			`A copy cannot be replaced by itself (${name}).`,
			'Name another copy of the same pattern in replacedBy.'
		);
	const setup = request.setup ?? existing?.setup;
	return {
		...(lifecycle === undefined ? {} : { lifecycle }),
		...(replacedBy === undefined ? {} : { replacedBy }),
		...(setup === undefined ? {} : { setup }),
		...(existing?.contexts === undefined ? {} : { contexts: existing.contexts }),
	};
}

function checkSetup(pattern: PatternFile | undefined, name: string, setup: string | undefined) {
	if (setup === undefined) return;
	if (pattern?.setups?.[setup]) return;
	const known = Object.keys(pattern?.setups ?? {});
	throw saveError(
		'SETUP_UNKNOWN',
		`Pattern ${pattern?.pattern ?? name} declares no setup '${setup}'.`,
		known.length
			? `Name one of the pattern's setups (${known.join(', ')}), or declare '${setup}' under setups in pattern.json.`
			: `Declare '${setup}' under setups in pattern.json before binding a copy to it.`,
		{ setup, known }
	);
}

/** Refuse to demote a complete copy unless asked (`COPY_DOWNGRADE_REFUSED`, PA-2). */
function guardDowngrade(
	request: PatternSaveRequest,
	existing: CopySourceRecord | undefined,
	status: 'complete' | 'draft',
	stripped: StrippedItem[],
	remount: PatternSaveResult['remount'],
	label: string
): void {
	if (existing?.status !== 'complete' || status !== 'draft' || request.allowDowngrade === true)
		return;
	throw saveError(
		'COPY_DOWNGRADE_REFUSED',
		`Saving ${label} again would demote it from complete to draft.`,
		'Fix the stripped items or remount errors so the copy stays complete, or pass allowDowngrade: true to demote it to draft.',
		{ stripped, remount }
	);
}

/** Refuse, before anything is written, a record the copy loader would not load back. */
async function assertValidRecord(record: CopySourceRecord): Promise<void> {
	const { copySourceRecordSchema } = await import('./pattern-save-schema.js');
	const parsed = copySourceRecordSchema.safeParse(record);
	if (parsed.success) return;
	throw saveError(
		'COPY_RECORD_INVALID',
		`The copy record would not be valid: ${parsed.error.issues
			.map((issue) => `${issue.path.join('.') || '(record)'}: ${issue.message}`)
			.join('; ')}`,
		'Save a smaller region (at most 64 custom element tags and 256 tokens), or split it into several copies.'
	);
}

async function writeRecord(files: { json: string }, record: CopySourceRecord): Promise<void> {
	const ordered: CopySourceRecord = {
		pattern: record.pattern,
		name: record.name,
		status: record.status,
		...(record.lifecycle === undefined ? {} : { lifecycle: record.lifecycle }),
		...(record.replacedBy === undefined ? {} : { replacedBy: record.replacedBy }),
		editedInPlace: record.editedInPlace,
		origin: record.origin,
		dependencies: record.dependencies,
		tokens: record.tokens,
		...(record.themeStylesheet === undefined ? {} : { themeStylesheet: record.themeStylesheet }),
		stripped: record.stripped,
		...(record.setup === undefined ? {} : { setup: record.setup }),
		...(record.contexts === undefined ? {} : { contexts: record.contexts }),
		revision: record.revision,
		fingerprint: record.fingerprint,
		...(record.changeNote === undefined ? {} : { changeNote: record.changeNote }),
	};
	await writeFileAtomic(files.json, canonicalJson(ordered));
}

function screenshotPath(pattern: string, name: string): string {
	return `${COPY_SCREENSHOTS_DIRECTORY}/${pattern}/${name}.png`;
}

/** Mode 1: capture a region from a rendered specimen and save it as a copy. */
async function capture(ctx: SaveContext, request: PatternSaveRequest): Promise<PatternSaveResult> {
	const { config } = ctx.host;
	const pattern = request.pattern as string;
	const name = request.name as string;
	const loaded = localPattern(config, pattern);
	let patternFile: string;
	let createdPattern = false;
	if (loaded) {
		patternFile = resolve(config.root, loaded.file);
	} else {
		if (request.createPattern !== true) throw patternUnknown(config, pattern);
		patternFile = resolve(
			dirname(config.file),
			DEFAULT_PATTERNS_DIRECTORY,
			pattern,
			'pattern.json'
		);
		if (existsSync(patternFile))
			throw saveError(
				'PATTERN_UNKNOWN',
				`${rootRelative(config.root, patternFile)} exists but does not load as a valid pattern.`,
				'Run specimen-validate and fix the pattern file; createPattern never overwrites one.',
				{ pattern }
			);
		if (!patternFileVisible(config, patternFile))
			throw saveError(
				'PATTERN_UNKNOWN',
				`A new pattern at ${rootRelative(config.root, patternFile)} would not match the configured patterns globs.`,
				`Add '${DEFAULT_PATTERNS_DIRECTORY}/*/pattern.json' to patterns in specimen.config.json, or create the pattern where the globs look.`,
				{ pattern }
			);
		createdPattern = true;
	}
	const patternData: PatternFile | undefined = loaded ?? { pattern, scope: 'composition' };
	const files = copyFiles(patternFile, name);
	const screenshot = screenshotPath(pattern, name);
	await containedPaths(config.root, [
		patternFile,
		files.json,
		files.html,
		files.css,
		resolve(config.root, screenshot),
	]);
	const exists = existsSync(files.json) || existsSync(files.html) || existsSync(files.css);
	if (exists && request.replace !== true)
		throw saveError(
			'ALREADY_EXISTS',
			`Copy ${pattern}/${name} already exists.`,
			'Choose another copy name, or pass replace: true to overwrite the existing copy.',
			{ pattern, name }
		);
	const existing = exists ? await readExisting(config.root, files) : undefined;
	const keep = carried(request, existing, name);
	checkSetup(patternData, pattern, keep.setup);

	// Where the region is: a Pointing point names its specimen and element; a target is resolved.
	let origin: CopyOrigin;
	let ref: string;
	if (request.point !== undefined) {
		const point = await readPointFile(config.root, request.point);
		const changed = await diffRecordedDigests(config.root, point.source.digests);
		if (changed.length > 0)
			throw pointError(
				'POINT_STALE',
				`Point ${point.id} is stale (${changed.join(', ')}).`,
				'Run specimen-point again to capture a fresh point id before saving.',
				{ id: point.id, changed }
			);
		const context = normalizePointContextInput(point.context, 'pointer');
		const roleName = point.identity.roleName;
		origin = {
			id: point.specimen,
			...(point.checkpoint === undefined ? {} : { checkpoint: point.checkpoint }),
			...(Object.keys(context).length ? { context } : {}),
			...(roleName ? { target: { role: roleName.role, name: roleName.name } } : {}),
		};
		if (!config.entries.some((entry) => entry.id === origin.id))
			throw specimenNotFoundError(
				origin.id,
				config.entries.map((entry) => entry.id)
			);
		ref = climbToHost(point.element.ref);
	} else {
		const id = request.id as string;
		const entry = config.entries.find((item) => item.id === id);
		if (!entry || entry.job)
			throw specimenNotFoundError(
				id,
				config.entries.filter((item) => !item.job).map((item) => item.id)
			);
		origin = {
			id,
			...(request.checkpoint === undefined ? {} : { checkpoint: request.checkpoint }),
			...(request.context === undefined ? {} : { context: request.context }),
			...(request.target === undefined ? {} : { target: request.target }),
		};
		const located = await ctx.host.render({
			id,
			...(request.checkpoint === undefined ? {} : { checkpoint: request.checkpoint }),
			...(request.context === undefined ? {} : { context: request.context }),
			target: request.target,
		});
		if (!located.ref)
			throw saveError(
				'TARGET_NOT_FOUND',
				`No element matches the target in ${id}.`,
				'Name a { role, name } target (or Pointing point) that matches an accessible element in the rendered specimen.'
			);
		ref = climbToHost(located.ref);
	}

	const allowedTags = [...ctx.manifests.keys()].sort();
	let shown: CopyRenderResult;
	try {
		shown = await ctx.host.render({
			id: origin.id,
			...(origin.checkpoint === undefined ? {} : { checkpoint: origin.checkpoint }),
			...(origin.context === undefined ? {} : { context: origin.context }),
			extract: { ref, allowedTags },
		});
	} catch (error) {
		if (!String((error as Error).message).includes('is not in the page')) throw error;
		// The element the point or target named was there a moment ago and is gone now.
		throw request.point !== undefined
			? pointError(
					'POINT_STALE',
					`Point ${request.point} names ${ref}, which ${origin.id} no longer renders.`,
					'Run specimen-point again to capture a fresh point id before saving.',
					{ id: request.point, ref }
				)
			: saveError(
					'TARGET_NOT_FOUND',
					`The target's element (${ref}) was gone when ${origin.id} rendered again.`,
					'Name a { role, name } target (or Pointing point) that matches an accessible element in the rendered specimen.',
					{ id: origin.id, ref }
				);
	}
	const region = shown.region;
	if (!region) throw new Error(`The page returned no region for ${origin.id} at ${ref}.`);
	const html = exampleMarkup(region.html);
	const css = region.css.trim();
	await mkdir(resolve(config.root, dirname(screenshot)), { recursive: true });
	const rootRef = `root/${region.tag}:1`;
	const remounted = await ctx.host.render({
		id: origin.id,
		context: { ...origin.context, ...regionContainer(shown.elements, ref) },
		remount: copyRemountMarkup(html, css, ctx.theme),
		isolated: true,
		extract: { ref: rootRef, allowedTags, audit: true },
		screenshot,
	});
	const again = remounted.region;
	if (!again) throw new Error(`The remounted copy of ${pattern}/${name} returned no region.`);
	const gone = (rel: string) =>
		region.removed.some((item) => rel === item || rel.startsWith(`${item}/`));
	const { differences, differing } = compareRemount(
		relativeElements(shown.elements, ref),
		relativeElements(remounted.elements, rootRef),
		region.removed,
		{ before: region.texts, after: again.texts }
	);
	const handlers = [
		...lostHandlers(region.bindings, again.bindings).filter((item) => !gone(item.rel)),
		...region.ancestors.map((item) => ({
			rel: `ancestor ${item.split(' ')[0]}`,
			kinds: [item.split(' ')[1] ?? ''],
		})),
		// Listeners on the document or window that the remount does not add again: delegated ones.
		...lostHandlers({ page: region.globals }, { page: again.globals }).map((item) => ({
			rel: 'the document or window',
			kinds: item.kinds,
		})),
	];
	const stripped = strippedItems(region, boundDataHosts(differing), handlers);
	const errors = remounted.errors;
	const limits = limitDifferences(html, css);
	const allDifferences = [
		...limits,
		...differences,
		...observationDifferences(shown, remounted, css),
	];
	const same = allDifferences.length === limits.length && errors.length === 0;
	const status = stripped.length === 0 && same && limits.length === 0 ? 'complete' : 'draft';
	const remount: PatternSaveResult['remount'] = {
		same,
		errors,
		...(allDifferences.length ? { differences: allDifferences.slice(0, MAX_DIFFERENCES) } : {}),
	};
	guardDowngrade(request, existing, status, stripped, remount, `${pattern}/${name}`);

	const htmlText = withNewline(html);
	const cssText = withNewline(css);
	const revision = copyRevision(htmlText, cssText);
	// From the browser's parse of what is saved, not the text: raw `<style>` text can hold what
	// reads as a comment, and an element stripped takes everything inside it.
	const dependencies = customTagsOf(region.kept);
	const tokens = externalTokens(htmlText, cssText);
	const themeStylesheet = copyTheme(config.config.pack?.themeStylesheet, tokens, dependencies);
	const changeNote =
		request.changeNote ?? (existing?.revision === revision ? existing.changeNote : undefined);
	const record: CopySourceRecord = {
		pattern,
		name,
		status,
		...keep,
		editedInPlace: false,
		origin,
		dependencies,
		tokens,
		...(themeStylesheet === undefined ? {} : { themeStylesheet }),
		stripped,
		revision,
		fingerprint: copyFingerprint(dependencies, ctx.manifests),
		...(changeNote === undefined ? {} : { changeNote }),
	};

	await assertValidRecord(record);
	const written: string[] = [];
	if (createdPattern) {
		await writeFileAtomic(
			patternFile,
			`${JSON.stringify({ pattern, scope: 'composition' }, null, '\t')}\n`
		);
		written.push(rootRelative(config.root, patternFile));
	}
	await writeFileAtomic(files.html, htmlText);
	await writeFileAtomic(files.css, cssText);
	await writeRecord(files, record);
	written.push(
		...[files.html, files.css, files.json].map((file) => rootRelative(config.root, file))
	);
	return result(record, {
		written,
		created: { pattern: createdPattern, copy: !exists },
		remount,
		screenshot,
		gaps: guidanceGaps(patternData),
	});
}

function result(
	record: CopySourceRecord,
	rest: Pick<PatternSaveResult, 'written' | 'created' | 'remount' | 'screenshot' | 'gaps'>
): PatternSaveResult {
	return {
		pattern: record.pattern,
		implementation: record.name,
		status: record.status,
		lifecycle: record.lifecycle ?? 'stable',
		...(record.replacedBy === undefined ? {} : { replacedBy: record.replacedBy }),
		revision: record.revision,
		fingerprint: record.fingerprint,
		tokens: record.tokens,
		...(record.themeStylesheet === undefined ? {} : { themeStylesheet: record.themeStylesheet }),
		written: rest.written,
		created: rest.created,
		stripped: record.stripped,
		remount: rest.remount,
		screenshot: rest.screenshot,
		gaps: rest.gaps,
	};
}

/** Mode 2: re-verify a copy edited on disk, promoting it to complete when it is clean. */
async function verifyInPlace(
	ctx: SaveContext,
	request: PatternSaveRequest
): Promise<PatternSaveResult> {
	const { config } = ctx.host;
	const pattern = request.pattern as string;
	const name = request.name as string;
	const loaded = localPattern(config, pattern);
	if (!loaded) throw patternUnknown(config, pattern);
	const files = copyFiles(resolve(config.root, loaded.file), name);
	const screenshot = screenshotPath(pattern, name);
	await containedPaths(config.root, [
		files.json,
		files.html,
		files.css,
		resolve(config.root, screenshot),
	]);
	const missing = [files.html, files.css, files.json].filter((file) => !existsSync(file));
	if (missing.length > 0)
		throw saveError(
			'COPY_NOT_FOUND',
			`Copy ${pattern}/${name} is missing ${missing.map((file) => rootRelative(config.root, file)).join(', ')}.`,
			'Run specimen-pattern-save in capture mode (id + target/point) before re-verifying in place.',
			{ pattern, name }
		);
	const existing = (await readExisting(config.root, files)) as CopySourceRecord;
	const keep = carried(request, existing, name);
	checkSetup(loaded, pattern, keep.setup);
	if (!config.entries.some((entry) => entry.id === existing.origin.id && !entry.job))
		throw specimenNotFoundError(
			existing.origin.id,
			config.entries.filter((entry) => !entry.job).map((entry) => entry.id)
		);
	const [htmlText, cssText] = await Promise.all([
		readFile(files.html, 'utf8'),
		readFile(files.css, 'utf8'),
	]);
	await mkdir(resolve(config.root, dirname(screenshot)), { recursive: true });
	const remounted = await ctx.host.render({
		id: existing.origin.id,
		...(existing.origin.context === undefined ? {} : { context: existing.origin.context }),
		remount: copyRemountMarkup(htmlText, cssText, ctx.theme),
		isolated: true,
		extract: { ref: 'root', allowedTags: [...ctx.manifests.keys()].sort(), audit: true },
		screenshot,
	});
	const region = remounted.region;
	if (!region) throw new Error(`The page returned no markup for ${pattern}/${name}.`);
	// The remounted tags, past the mount root and the styles this save put before the markup.
	const injected = Number(ctx.theme !== null && ctx.theme !== '') + Number(cssText !== '');
	const mountedTags = region.tags.slice(1 + injected).map((tag) => tag.toLowerCase());
	const writtenTags = startTagNames(htmlText);
	const differences: string[] = [...observationDifferences(remounted, remounted, cssText)];
	if (mountedTags.join(' ') !== writtenTags.join(' '))
		differences.push(
			'The markup did not mount as written: the browser parsed different elements from it.'
		);
	const limits = limitDifferences(htmlText.trim(), cssText.trim());
	const stripped = strippedItems(region, [], null);
	const errors = remounted.errors;
	const same = differences.length === 0 && errors.length === 0;
	const status = stripped.length === 0 && same && limits.length === 0 ? 'complete' : 'draft';
	const allDifferences = [...limits, ...differences];
	const remount: PatternSaveResult['remount'] = {
		same,
		errors,
		...(allDifferences.length ? { differences: allDifferences } : {}),
	};
	guardDowngrade(request, existing, status, stripped, remount, `${pattern}/${name}`);
	const revision = copyRevision(htmlText, cssText);
	const dependencies = customTagsOf(mountedTags);
	const tokens = externalTokens(htmlText, cssText);
	const themeStylesheet = copyTheme(config.config.pack?.themeStylesheet, tokens, dependencies);
	const changeNote =
		request.changeNote ?? (existing.revision === revision ? existing.changeNote : undefined);
	const record: CopySourceRecord = {
		pattern,
		name,
		status,
		...keep,
		editedInPlace: true,
		origin: existing.origin,
		dependencies,
		tokens,
		...(themeStylesheet === undefined ? {} : { themeStylesheet }),
		stripped,
		revision,
		fingerprint: copyFingerprint(dependencies, ctx.manifests),
		...(changeNote === undefined ? {} : { changeNote }),
	};
	await assertValidRecord(record);
	await writeRecord(files, record);
	return result(record, {
		written: [rootRelative(config.root, files.json)],
		created: { pattern: false, copy: false },
		remount,
		screenshot,
		gaps: guidanceGaps(loaded),
	});
}

/** The copies whose fingerprint no longer matches the manifests, with no browser. */
export function staleCopies(
	config: LoadedConfig,
	manifests: CopyManifests,
	pattern?: string
): PatternBatchPreviewEntry[] {
	const out: PatternBatchPreviewEntry[] = [];
	for (const copy of config.patterns?.copies ?? []) {
		const { record } = copy;
		if (pattern !== undefined && record.pattern !== pattern) continue;
		if (copyFingerprint(record.dependencies, manifests) === record.fingerprint) continue;
		const reason = record.editedInPlace
			? 'The copy was edited in place; update its .html/.css and re-verify it with replace: true.'
			: !copy.current
				? 'The copy was edited after it was verified; capturing it again would discard the edit. Verify it with replace: true first.'
				: record.origin.target === undefined
					? 'The copy has no durable origin.target to capture again from.'
					: undefined;
		out.push({
			pattern: record.pattern,
			name: record.name,
			file: rootRelative(config.root, copy.files.json),
			tags: record.dependencies,
			origin: record.origin,
			canAutoRefresh: reason === undefined,
			...(reason === undefined ? {} : { reason }),
		});
	}
	return out.sort((left, right) =>
		left.pattern === right.pattern
			? left.name < right.name
				? -1
				: 1
			: left.pattern < right.pattern
				? -1
				: 1
	);
}

/** Mode 3: capture each stale copy again from its stored origin (PA-3). */
async function refreshStale(
	ctx: SaveContext,
	request: PatternSaveRequest
): Promise<PatternBatchRefreshResult> {
	const { config } = ctx.host;
	if (request.pattern !== undefined && !localPattern(config, request.pattern))
		throw patternUnknown(config, request.pattern);
	const stale = staleCopies(config, ctx.manifests, request.pattern);
	if (request.dryRun === true)
		return { dryRun: true, preview: stale, refreshed: [], downgraded: [], failed: [] };
	const outcome: PatternBatchRefreshResult = {
		dryRun: false,
		refreshed: [],
		downgraded: [],
		failed: [],
	};
	for (const entry of stale) {
		if (!entry.canAutoRefresh || !entry.origin.target) {
			outcome.failed.push({
				pattern: entry.pattern,
				name: entry.name,
				code: 'COPY_REFRESH_UNSUPPORTED',
				message: entry.reason ?? 'The copy cannot be captured again automatically.',
				suggestion: `Update ${entry.file.replace(/\.json$/, '.{html,css}')} by hand and run specimen-pattern-save with { pattern: '${entry.pattern}', name: '${entry.name}', replace: true }.`,
			});
			continue;
		}
		try {
			outcome.refreshed.push(
				await capture(ctx, {
					pattern: entry.pattern,
					name: entry.name,
					id: entry.origin.id,
					target: entry.origin.target,
					...(entry.origin.checkpoint === undefined ? {} : { checkpoint: entry.origin.checkpoint }),
					...(entry.origin.context === undefined ? {} : { context: entry.origin.context }),
					replace: true,
					...(request.allowDowngrade === undefined
						? {}
						: { allowDowngrade: request.allowDowngrade }),
				})
			);
		} catch (error) {
			const structured = error as SpecimenHostError;
			if (structured.code === 'COPY_DOWNGRADE_REFUSED') {
				const details = structured.details as
					| { stripped?: StrippedItem[]; remount?: PatternSaveResult['remount'] }
					| undefined;
				const differences = details?.remount?.differences ?? [];
				outcome.downgraded.push({
					pattern: entry.pattern,
					name: entry.name,
					code: 'COPY_DOWNGRADE_REFUSED',
					stripped: details?.stripped ?? [],
					errors: details?.remount?.errors ?? [],
					...(differences.length ? { differences } : {}),
					...(structured.suggestion ? { suggestion: structured.suggestion } : {}),
				});
			} else {
				outcome.failed.push({
					pattern: entry.pattern,
					name: entry.name,
					code: structured.code ?? 'SPECIMEN_PATTERN_SAVE_FAILED',
					message: structured.message || String(error),
					...(structured.suggestion ? { suggestion: structured.suggestion } : {}),
				});
			}
		}
	}
	return outcome;
}

/** Run `specimen-pattern-save` in the mode the request names. */
export async function runPatternSave(
	host: PatternSaveHost,
	raw: PatternSaveRequest
): Promise<PatternSaveResult | PatternBatchRefreshResult> {
	const request = await parseRequest(raw);
	const ctx: SaveContext = {
		host,
		manifests: await copyManifests(host.config).catch((error: Error) => {
			throw saveError(
				'PACK_DEPENDENCY_UNREADABLE',
				`The manifests a copy is checked against could not be read: ${error.message}`,
				'Make the manifest, pack.dependencies and pack.localElements.manifest in specimen.config.json name readable custom elements manifests or pack roots.'
			);
		}),
		theme: await themeStylesheetText(host.config.file, host.config.config.pack?.themeStylesheet),
	};
	if (request.refreshStale === true) return refreshStale(ctx, request);
	if (request.id === undefined && request.target === undefined && request.point === undefined)
		return verifyInPlace(ctx, request);
	return capture(ctx, request);
}
