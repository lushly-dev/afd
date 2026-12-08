/**
 * @fileoverview Step 10's four commands (phase 7 specification, section 11; D197, D215, D219): `app-export`, which
 * returns a version's files or the draft's as a package directory the repository workflow builds, checks and packs
 * (11.1), and `app-import`, `app-import-chunk` and `app-import-finish`, which make a new artifact from such a package's
 * files, renamed when its id is taken (11.2). In the builder's chunk with step 4's commands.
 *
 * Import reads the manifest with the check the host injects (D213, `parseManifestToml`), so a shell without one
 * answers `APP_CHECK_UNAVAILABLE`, as `app-check` does.
 */

import type { CommandContext, CommandResult } from '@lushly-dev/afd-core';
import type { JsonSchema, ZodCommandDefinition } from '@lushly-dev/afd-server/define';
import type { BatchOperation, DataAdapter } from '@lushly-dev/local-db';
import { regex as zRegex } from 'zod/mini';
import type { LoamKernelErrorCode } from '../errors.js';
import { measureJson, utf8Bytes } from '../limits.js';
import type { ScopeRuntime } from '../scope/runtime.js';
import type { ArtifactKit } from './artifacts.js';
import {
	type AppArtifactMetadataV1,
	type AppCheckPortSource,
	type AppCheckPortV1,
	ARTIFACT_ID_PATTERN,
	ARTIFACT_INSTANCE_PATTERN,
	ARTIFACT_LIMITS,
	ARTIFACT_TABLE,
	ARTIFACT_VERSION_TABLE,
	artifactVersionRecordId,
	deriveInstanceId,
	generateArtifactId,
	isReservedArtifactInstance,
	isWorkerAppManifest,
	type StoredAppArtifactV1,
	type StoredAppVersionV1,
	validateDraftPath,
	validateMetadataText,
} from './records.js';

/** Workspace store table of the chunks of an import not yet finished (D215), one row per person and `importId`. */
export const ARTIFACT_IMPORT_TABLE = 'app_artifact_import';

/** An unfinished import's chunks, dropped an hour after its first (D215). */
export const IMPORT_TTL_MS = 60 * 60 * 1000;

/** A caller's name for its import (D215): letters, digits, `_` and `-`. */
export const IMPORT_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

/** How many unfinished imports a person holds at once, so held chunks stay bounded (2 MiB each). */
export const MAX_OPEN_IMPORTS = 4;

/** One person's unfinished import, as {@link ARTIFACT_IMPORT_TABLE} keeps it: only the files an import keeps. */
export interface ArtifactImportV1 {
	id: string;
	workspace: string;
	person: string;
	importId: string;
	/** The last chunk's `seq`; the next must be one more. */
	seq: number;
	files: Record<string, string>;
	/** The first chunk's call time, in epoch milliseconds, from which the hour runs. */
	startedAt: number;
}

const importRecordId = (workspace: string, person: string, importId: string): string =>
	`${encodeURIComponent(workspace)}/${encodeURIComponent(person)}/${importId}`;

/** Whether an import keeps a package's path (11.2): the manifest, `README.md`, `src/` and `tests/`; never `dist/`. */
export function isImportedPath(path: string): boolean {
	return (
		path === 'loam-app.toml' ||
		path === 'README.md' ||
		path.startsWith('src/') ||
		path.startsWith('tests/')
	);
}

/** The package's `package.json` (11.1): its name, a module, the SDK as a peer, and Vite to build it. */
function packageJson(name: string): string {
	return `${JSON.stringify(
		{
			name,
			private: true,
			type: 'module',
			scripts: { build: 'vite build' },
			peerDependencies: { '@lushly-dev/loam-sdk': '*' },
			devDependencies: { vite: '^8.3.0' },
		},
		null,
		'\t'
	)}\n`;
}

/**
 * The package's `vite.config.js` (11.1): one `vite build` writes each entry present as a classic IIFE bundle, the
 * handlers always and the view only when `src/view.js` is there. Vite's app builder builds each environment, the
 * handlers as its `client` and the view as a second one; it imports nothing, so it runs wherever Vite does.
 */
function viteConfig(view: boolean): string {
	return [
		"// Written by Loam's builder (`app-export`): one `vite build` writes each entry as a classic IIFE bundle in",
		'// `dist/`, which `loam app check` and `loam app pack` read.',
		'const bundle = (input, file) => ({',
		"\tconsumer: 'client',",
		'\tbuild: {',
		"\t\toutDir: 'dist',",
		'\t\temptyOutDir: false,',
		'\t\tcopyPublicDir: false,',
		'\t\tmodulePreload: false,',
		"\t\trollupOptions: { input, output: { format: 'iife', entryFileNames: file } },",
		'\t},',
		'});',
		'',
		'export default {',
		'\tbuilder: {},',
		'\tenvironments: {',
		"\t\tclient: bundle('src/handlers.js', 'handlers.js'),",
		...(view ? ["\t\tview: bundle('src/view.js', 'view.js'),"] : []),
		'\t},',
		'};',
		'',
	].join('\n');
}

/**
 * An artifact's files as a package directory (11.1): its files, by path, then `package.json` and `vite.config.js`,
 * which take the place of any file of the same path.
 */
export function exportPackage(
	instance: string,
	files: Readonly<Record<string, string>>
): { name: string; files: Record<string, string> } {
	const name = `@workspace/${instance}`;
	const all: Record<string, string> = {
		...files,
		'package.json': packageJson(name),
		'vite.config.js': viteConfig(Object.hasOwn(files, 'src/view.js')),
	};
	const out: Record<string, string> = {};
	for (const path of Object.keys(all).sort()) out[path] = all[path] as string;
	return { name, files: out };
}

/** `from`, a command's `from-…`, or a resource's `ui://from/…`, given `to`; any other value as it is. */
export function renamedValue(value: string, from: string, to: string): string {
	if (value === from) return to;
	if (value.startsWith(`${from}-`)) return `${to}${value.slice(from.length)}`;
	const prefix = `ui://${from}/`;
	if (value.startsWith(prefix)) return `ui://${to}/${value.slice(prefix.length)}`;
	return value;
}

/**
 * Whether a rename rewrites the string at `path`, the manifest's keys down to it with array places left out (11.2):
 * `plugin.id` and `plugin.domains`; the names of the app's own commands and skills, and the commands its surfaces name;
 * its resources' URIs, wherever one is named; and its document types' ids and the actions its automations offer
 * (13.5). Never a grant's or a call's names, which are the host's or another app's.
 */
function isRenamedPath(path: readonly string[]): boolean {
	const key = path[path.length - 1];
	if (path[0] === 'grants' || path[0] === 'calls') return false;
	// A document type's id (`<id>` or `<id>-…`) and each action `ui.automations` offers (13.5); a trigger's `event` is
	// within the app, so it needs none (13.2).
	if (path.length === 3 && path[0] === 'ui') {
		if (path[1] === 'documents' && key === 'id') return true;
		if (path[1] === 'automations' && key === 'actions') return true;
	}
	if (key === 'id' || key === 'domains') return path.length === 2 && path[0] === 'plugin';
	return (
		key === 'name' ||
		key === 'command' ||
		key === 'uri' ||
		key === 'resource' ||
		key === 'resourceUri'
	);
}

/** Milestone C's prompts (5.3, 13.3), whose `expect` values a rename rewrites. */
export const AFFORDANCE_PATH = 'tests/affordance.json';

/**
 * `tests/affordance.json` with each prompt's `expect` that begins `<from>-` renamed (13.3), so a renamed copy's prompts
 * still name its commands. The text is kept as written but for those values when an in-place rewrite parses to exactly
 * that; when it cannot (an `expect` key elsewhere, or one written with escapes), the renamed file is written out again,
 * indented as the original. A file that does not parse, or has no `prompts` array, is kept as it is, for `app-check`.
 */
export function renameAffordance(text: string, from: string, to: string): string {
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		return text;
	}
	const prompts = (parsed as { prompts?: unknown } | null)?.prompts;
	if (!Array.isArray(prompts)) return text;
	const expected = structuredClone(parsed) as { prompts: unknown[] };
	for (const prompt of expected.prompts) {
		const each = prompt as { expect?: unknown } | null;
		if (typeof each?.expect === 'string' && each.expect.startsWith(`${from}-`))
			each.expect = `${to}${each.expect.slice(from.length)}`;
	}
	const renamed = text.replace(
		new RegExp(`("expect"\\s*:\\s*")${from}-`, 'g'),
		(_whole, head: string) => `${head}${to}-`
	);
	try {
		if (canonical(JSON.parse(renamed)) === canonical(expected)) return renamed;
	} catch {}
	if (canonical(parsed) === canonical(expected)) return text;
	const indent = /\n([ \t]+)\S/.exec(text)?.[1] ?? '\t';
	return `${JSON.stringify(expected, null, indent)}${text.endsWith('\n') ? '\n' : ''}`;
}

const HEADER_LINE = /^\s*\[\[?([^[\]]+)\]\]?\s*(?:#.*)?$/;
const KEY_START =
	/^\s*((?:[A-Za-z0-9_-]+|"[^"\\\n]*"|'[^'\n]*')(?:\s*\.\s*(?:[A-Za-z0-9_-]+|"[^"\\\n]*"|'[^'\n]*'))*)\s*=/;
/** In a value: a string, a key of an inline table, or an inline table's brace, in the order written. */
const VALUE_TOKEN = /"((?:[^"\\\n]|\\.)*)"|'([^'\n]*)'|([A-Za-z0-9_-]+)\s*=|([{}])/g;

/**
 * A line without its comment: what is before a `#` that no string holds. A multi-line string opened on the line and
 * not closed there keeps the rest of it.
 */
function codeOf(line: string): string {
	let at = 0;
	while (at < line.length) {
		const triple = line.startsWith('"""', at) ? '"""' : line.startsWith("'''", at) ? "'''" : '';
		if (triple) {
			const close = line.indexOf(triple, at + 3);
			if (close === -1) return line;
			at = close + 3;
		} else if (line[at] === '"') {
			at++;
			while (at < line.length && line[at] !== '"') at += line[at] === '\\' ? 2 : 1;
			at++;
		} else if (line[at] === "'") {
			const close = line.indexOf("'", at + 1);
			if (close === -1) return line;
			at = close + 1;
		} else if (line[at] === '#') return line.slice(0, at);
		else at++;
	}
	return line;
}

/** A dotted key's parts, unquoted. */
const keyParts = (dotted: string): string[] =>
	dotted
		.split('.')
		.map((part) => part.trim().replace(/^(["'])(.*)\1$/, '$2'))
		.filter((part) => part.length > 0);

/**
 * The manifest's text with `from` renamed `to` (11.2): each string written where {@link isRenamedPath} holds, by the
 * table it is in and the keys before it, a multi-line array's included. The source is kept as written otherwise; a line
 * of a multi-line string is never read, and {@link renameManifest} checks the result by parsing it.
 */
export function renameManifestText(text: string, from: string, to: string): string {
	let table: string[] = [];
	let multiline: string | undefined;
	let depth = 0;
	let path: string[] = [];
	return text
		.split('\n')
		.map((line) => {
			if (multiline !== undefined) {
				if (line.split(multiline).length % 2 === 0) multiline = undefined;
				return line;
			}
			// A comment is the author's, and is never read: a quote or a key in it is not one.
			const code = codeOf(line);
			for (const quote of ['"""', "'''"])
				if (code.includes(quote)) {
					// A multi-line string's text is the author's: the line is kept, and the parse decides.
					if (code.split(quote).length % 2 === 0) multiline = quote;
					return line;
				}
			let head = '';
			let value = code;
			if (depth === 0) {
				const header = HEADER_LINE.exec(line);
				if (header) {
					table = keyParts(header[1] as string);
					return line;
				}
				const key = KEY_START.exec(code);
				if (!key) return line;
				head = key[0];
				value = code.slice(head.length);
				path = [...table, ...keyParts(key[1] as string)];
			}
			// An inline table's keys sit under the key before its brace; after its close, the scan is back there.
			let base = path;
			let at = path;
			const outer: string[][] = [];
			const renamed = value.replace(
				VALUE_TOKEN,
				(
					whole,
					basic: string | undefined,
					literal: string | undefined,
					inner?: string,
					brace?: string
				) => {
					if (inner !== undefined) {
						at = [...base, inner];
						return whole;
					}
					if (brace === '{') {
						outer.push(base);
						base = at;
						return whole;
					}
					if (brace === '}') {
						base = outer.pop() ?? path;
						at = base;
						return whole;
					}
					// An identifier or a resource's URI holds no escape, so a string with one is left as written.
					if (basic?.includes('\\') || !isRenamedPath(at)) return whole;
					const read = basic ?? literal ?? '';
					const next = renamedValue(read, from, to);
					if (next === read) return whole;
					return basic !== undefined ? `"${next}"` : `'${next}'`;
				}
			);
			const bare = value.replace(/"(?:[^"\\\n]|\\.)*"|'[^'\n]*'/g, '');
			for (const char of bare) {
				if (char === '[' || char === '{') depth++;
				else if (char === ']' || char === '}') depth = Math.max(0, depth - 1);
			}
			return `${head}${renamed}${line.slice(code.length)}`;
		})
		.join('\n');
}

/** A record that keeps every own key, `__proto__` among them, as data. */
const record = (): Record<string, unknown> => Object.create(null) as Record<string, unknown>;

/** What {@link renameManifestText} should make of the parsed manifest: the same rule, by path, on the parsed tree. */
function renamedTree(
	node: unknown,
	from: string,
	to: string,
	path: readonly string[] = []
): unknown {
	if (typeof node === 'string') return isRenamedPath(path) ? renamedValue(node, from, to) : node;
	if (Array.isArray(node)) return node.map((item) => renamedTree(item, from, to, path));
	if (typeof node === 'object' && node !== null && !(node instanceof Date)) {
		const out = record();
		for (const [name, value] of Object.entries(node))
			out[name] = renamedTree(value, from, to, [...path, name]);
		return out;
	}
	return node;
}

/** JSON text with each object's keys sorted, for comparing two parsed manifests. */
function canonical(value: unknown): string {
	return JSON.stringify(value, (_key, item: unknown) => {
		if (typeof item !== 'object' || item === null || Array.isArray(item)) return item;
		const out = record();
		for (const name of Object.keys(item).sort())
			out[name] = (item as Record<string, unknown>)[name];
		return out;
	});
}

/**
 * Rename a manifest's plugin id (11.2): `plugin.id`, `plugin.domains`, each command's domain prefix and each resource's
 * `ui://` prefix. The renamed text must parse to the original with exactly that rule applied, and name `to`, or it is
 * undefined: a manifest written so that the rule cannot be applied line by line is refused, never half renamed.
 */
export function renameManifest(
	text: string,
	parsed: Record<string, unknown>,
	from: string,
	to: string,
	parse: (source: string) => Record<string, unknown>
): string | undefined {
	const renamed = renameManifestText(text, from, to);
	let reread: Record<string, unknown>;
	try {
		reread = parse(renamed);
	} catch {
		return undefined;
	}
	const plugin = reread.plugin as { id?: unknown; domains?: unknown } | undefined;
	if (plugin?.id !== to) return undefined;
	return canonical(reread) === canonical(renamedTree(parsed, from, to)) ? renamed : undefined;
}

export interface ExportCommandDeps {
	store: DataAdapter;
	scope: ScopeRuntime;
	workspace: string;
	kit: ArtifactKit;
	/** The check the host injects (D213), whose manifest reader an import uses. */
	appCheck?: AppCheckPortSource | undefined;
	maxInputBytes(): number;
	/** The artifacts' lock (step 4): an import's ids are chosen and written under it. */
	serial<T>(work: () => Promise<T>): Promise<T>;
	/** The artifact's row when the caller owns it, or the refusal (`APP_ARTIFACT_NOT_FOUND`, `APP_NOT_OWNER`). */
	owned(
		id: string | undefined,
		context: CommandContext
	): Promise<{ row: StoredAppArtifactV1; person: string } | { refusal: CommandResult<never> }>;
	/** Every instance and app id an artifact may not take (5.3), as `app-create` reads them. */
	takenInstances(): Promise<Set<string>>;
	/** What a read shows of an artifact: its record without its files (section 6). */
	shownMetadata(row: StoredAppArtifactV1): AppArtifactMetadataV1;
	/** The check could not be had (D213): `APP_CHECK_UNAVAILABLE`. */
	checkUnavailable(cause?: unknown): CommandResult<never>;
}

type Refused = { refusal: CommandResult<never> };

interface ImportPlan {
	files: Record<string, string>;
	title: string;
	instance: string;
	renamed?: { from: string; to: string };
}

interface ImportResultV1 {
	artifact: AppArtifactMetadataV1;
	renamed?: { from: string; to: string };
}

const WRITE_EXPOSE = Object.freeze({ palette: true, agent: true, mcp: false, cli: false });
const READ_EXPOSE = Object.freeze({ palette: true, agent: true, mcp: true, cli: true });

/** Step 10's commands, their journal and preflight hooks, over step 4's store and lock. */
export function createExportCommands(deps: ExportCommandDeps) {
	const { store, scope, workspace, kit } = deps;
	const { z } = kit;

	const fail = (
		code: LoamKernelErrorCode,
		message: string,
		suggestion: string,
		details?: Record<string, unknown>
	): CommandResult<never> =>
		kit.kernelFailure(code, message, suggestion, details ? { details } : {});

	const invalid = (
		message: string,
		details?: Record<string, unknown>,
		suggestion = 'Export the app from a builder with app-export, or make it a version 5 worker app (`runtime = "worker"` in `[view]`)'
	): Refused => ({
		refusal: fail('APP_IMPORT_INVALID', message, suggestion, details),
	});
	/**
	 * A file named in a refusal by its place among those sent (from 1), never by its path: a refusal has no artifact to
	 * taint (3.7), so it quotes nothing the package wrote.
	 */
	const fileAt = (files: Readonly<Record<string, string>>, path: string): { file: number } => ({
		file: Object.keys(files).indexOf(path) + 1,
	});

	const objectSchema = (properties: Record<string, JsonSchema>, required?: string[]): JsonSchema =>
		({
			type: 'object',
			properties,
			...(required && required.length > 0 ? { required } : {}),
			additionalProperties: false,
		}) as JsonSchema;
	const FILES_JSON = {
		type: 'object',
		propertyNames: { type: 'string' },
		additionalProperties: { type: 'string' },
	} as unknown as JsonSchema;

	/** An input over `inputBytes` (D215): refused, and journaled without its files. */
	const overInput = (
		input: unknown,
		context: CommandContext,
		suggestion: string
	): CommandResult<never> | undefined => {
		const bound = deps.maxInputBytes();
		if (!measureJson(input, bound).over) return undefined;
		kit.markOversized(scope, context);
		return fail(
			'APP_INPUT_TOO_LARGE',
			`Encoded input exceeds the ${bound}-byte input limit`,
			suggestion,
			{
				limit: 'inputBytes',
				max: bound,
			}
		);
	};

	/** The files an import keeps (11.2), each checked as a draft's file is (5.3, D215), beside those already held. */
	const keptFiles = (
		files: Readonly<Record<string, string>>,
		held: Readonly<Record<string, string>> = {}
	): Refused | { files: Record<string, string> } => {
		const kept: Record<string, string> = { ...held };
		for (const [path, text] of Object.entries(files)) {
			if (!isImportedPath(path)) continue;
			const at = fileAt(files, path);
			if (validateDraftPath(path))
				return invalid(
					`File ${at.file} of those sent has a path a draft cannot hold`,
					at,
					"Give the file a relative path under src/ or tests/, of at most 256 characters, with no '.' or '..' segment, backslash or control character"
				);
			if (text.includes('\0'))
				return invalid(
					`File ${at.file} of those sent holds a NUL byte; an app's files are UTF-8 text`,
					at,
					'Remove the NUL bytes from the file, or leave a binary file out of the package'
				);
			const bytes = utf8Bytes(text);
			if (bytes > ARTIFACT_LIMITS.maxFileBytes)
				return {
					refusal: fail(
						'APP_ARTIFACT_LIMIT',
						`File ${at.file} of those sent is ${bytes} bytes, over the ${ARTIFACT_LIMITS.maxFileBytes}-byte (224 KiB) per-file limit`,
						'Split the file into smaller modules, then import the package again',
						{ limit: 'fileBytes', max: ARTIFACT_LIMITS.maxFileBytes, actual: bytes, ...at }
					),
				};
			if (Object.hasOwn(held, path))
				return {
					refusal: fail(
						'VALIDATION_ERROR',
						`File ${at.file} of those sent was sent in an earlier part of this import`,
						'Send each file once, in one part',
						at
					),
				};
			kept[path] = text;
		}
		const count = Object.keys(kept).length;
		if (count > ARTIFACT_LIMITS.maxFiles)
			return {
				refusal: fail(
					'APP_ARTIFACT_LIMIT',
					`The package holds ${count} files an import keeps, over the ${ARTIFACT_LIMITS.maxFiles}-file limit`,
					'Remove files from src/ or tests/, then import the package again',
					{ limit: 'files', max: ARTIFACT_LIMITS.maxFiles, actual: count }
				),
			};
		let total = 0;
		for (const text of Object.values(kept)) total += utf8Bytes(text);
		if (total > ARTIFACT_LIMITS.maxDraftBytes)
			return {
				refusal: fail(
					'APP_ARTIFACT_LIMIT',
					`The package's kept files total ${total} bytes, over the ${ARTIFACT_LIMITS.maxDraftBytes}-byte (2 MiB) draft limit`,
					'Remove or shorten files in src/ or tests/, then import the package again',
					{ limit: 'draftBytes', max: ARTIFACT_LIMITS.maxDraftBytes, actual: total }
				),
			};
		return { files: kept };
	};

	/**
	 * What an import of `files` makes (11.2), or why not: a version 5 worker app's kept files, its title, and its
	 * instance, renamed when its plugin id is taken or reserved. Reads only; the caller holds the lock.
	 */
	const planImport = async (
		files: Readonly<Record<string, string>>,
		title: string | undefined
	): Promise<Refused | ImportPlan> => {
		const kept = keptFiles(files);
		if ('refusal' in kept) return kept;
		const manifestText = kept.files['loam-app.toml'];
		if (manifestText === undefined) return invalid('The package has no loam-app.toml');
		if (!deps.appCheck) return { refusal: deps.checkUnavailable() };
		let port: AppCheckPortV1;
		try {
			port = await deps.appCheck();
		} catch (cause) {
			return { refusal: deps.checkUnavailable(cause) };
		}
		let parsed: Record<string, unknown>;
		try {
			parsed = port.parseManifestToml(manifestText);
		} catch (cause) {
			// The parser's message quotes the file, so the refusal says only where (3.7).
			const { line, column } = (cause ?? {}) as { line?: unknown; column?: unknown };
			const where =
				Number.isInteger(line) && Number.isInteger(column)
					? { line: line as number, column: column as number }
					: undefined;
			return invalid(
				where
					? `loam-app.toml does not parse at line ${where.line}, column ${where.column}`
					: 'loam-app.toml does not parse as TOML',
				where,
				'Correct loam-app.toml there, and check it with loam app check, then import the package again'
			);
		}
		if (!isWorkerAppManifest(parsed))
			return invalid(
				'loam-app.toml is not a version 5 worker app: it needs `manifest_version = 5`, `kind = "view"` and `runtime = "worker"`'
			);
		const plugin = parsed.plugin as { id?: unknown; title?: unknown };
		const from = plugin.id;
		if (typeof from !== 'string' || !ARTIFACT_INSTANCE_PATTERN.test(from))
			return invalid(
				'`plugin.id` must be a lowercase letter, then up to 31 lowercase letters or digits',
				undefined,
				'Set `plugin.id` in loam-app.toml to a lowercase letter followed by up to 31 lowercase letters or digits, and `plugin.domains` to match'
			);
		const named = (title ?? (typeof plugin.title === 'string' ? plugin.title : from)).trim();
		const titleProblem =
			named.length === 0 || named.length > ARTIFACT_LIMITS.maxTitleLength
				? `An app title is 1 to ${ARTIFACT_LIMITS.maxTitleLength} characters`
				: validateMetadataText(named, 'title');
		if (titleProblem)
			return {
				refusal: fail(
					'VALIDATION_ERROR',
					titleProblem,
					title === undefined
						? 'Pass a title with app-import, or shorten `plugin.title` in loam-app.toml'
						: 'Pass a title of 1 to 80 characters with no control characters'
				),
			};
		const taken = await deps.takenInstances();
		if (!taken.has(from) && !isReservedArtifactInstance(from))
			return { files: kept.files, title: named, instance: from };
		const to = deriveInstanceId(from, taken);
		const renamed = renameManifest(manifestText, parsed, from, to, (source) =>
			port.parseManifestToml(source)
		);
		if (renamed === undefined)
			return invalid(
				`The id '${from}' is taken, and loam-app.toml could not be renamed to '${to}' line by line`,
				{ from, to },
				`Rename the app in loam-app.toml yourself, to '${to}' or another id not taken, then import the package again`
			);
		// A longer id makes a longer manifest: the renamed one is held to the limits again.
		const prompts = kept.files[AFFORDANCE_PATH];
		const final: Record<string, string> = {
			...kept.files,
			'loam-app.toml': renamed,
			...(prompts !== undefined ? { [AFFORDANCE_PATH]: renameAffordance(prompts, from, to) } : {}),
		};
		// Each rewritten file, the manifest and the prompts, then the package.
		const rewritten = ['loam-app.toml', ...(prompts !== undefined ? [AFFORDANCE_PATH] : [])];
		const large = rewritten
			.map((path) => ({ path, bytes: utf8Bytes(final[path] ?? '') }))
			.find((each) => each.bytes > ARTIFACT_LIMITS.maxFileBytes);
		let total = 0;
		for (const each of Object.values(final)) total += utf8Bytes(each);
		const over = large
			? {
					limit: 'fileBytes',
					max: ARTIFACT_LIMITS.maxFileBytes,
					actual: large.bytes,
					path: large.path,
				}
			: total > ARTIFACT_LIMITS.maxDraftBytes
				? {
						limit: 'draftBytes',
						max: ARTIFACT_LIMITS.maxDraftBytes,
						actual: total,
						path: 'loam-app.toml',
					}
				: undefined;
		if (over)
			return {
				refusal: fail(
					'APP_ARTIFACT_LIMIT',
					`Renamed to '${to}', ${over.limit === 'fileBytes' ? `${over.path} is` : "the package's kept files are"} ${over.actual} bytes, over the ${over.max}-byte limit`,
					`Rename the app in loam-app.toml yourself, or shorten ${over.limit === 'fileBytes' ? over.path : 'the package'}, then import the package again`,
					over
				),
			};
		return { files: final, title: named, instance: to, renamed: { from, to } };
	};

	/** Write the planned artifact with `more` in one batch, and answer as `app-import` does, with its undo. */
	const create = async (
		plan: ImportPlan,
		context: CommandContext,
		more: BatchOperation[] = []
	): Promise<CommandResult<ImportResultV1>> => {
		const nextRandom = () => context.random?.next() ?? Math.random();
		let id = generateArtifactId(nextRandom);
		while (await store.get<StoredAppArtifactV1>(ARTIFACT_TABLE, id))
			id = generateArtifactId(nextRandom);
		const now = new Date(kit.callNow(context)).toISOString();
		const stored: StoredAppArtifactV1 = {
			id,
			workspace,
			instance: plan.instance,
			title: plan.title,
			owner: kit.personOf(context),
			draft: 'editing',
			publication: 'none',
			revision: 1,
			files: plan.files,
			check: null,
			versions: 0,
			createdAt: now,
			updatedAt: now,
		};
		const { summary } = await store.batch([
			...more,
			{ method: 'PUT', path: `/${ARTIFACT_TABLE}/${encodeURIComponent(id)}`, body: stored },
		]);
		if (summary.failed > 0)
			throw new Error(`The store could not write the imported artifact '${id}'`);
		return kit.success(
			{
				artifact: deps.shownMetadata(stored),
				...(plan.renamed ? { renamed: { ...plan.renamed } } : {}),
			},
			{ undoCommand: 'app-artifact-delete', undoArgs: { artifact: id, onlyUnversioned: true } }
		);
	};

	// ─── app-export (11.1) ──────────────────────────────────────────────────────

	const exportInput = z.strictObject({
		artifact: z.optional(z.string().check(zRegex(ARTIFACT_ID_PATTERN))),
		version: z.optional(z.number().check(z.int(), z.minimum(1))),
	});

	const appExport = kit.define<typeof exportInput, { name: string; files: Record<string, string> }>(
		{
			name: 'app-export',
			title: 'Export app',
			description:
				"Return a version's files, or the draft's when no version is named, as a package directory with package.json and vite.config.js",
			category: 'builder',
			mutation: false,
			executionTime: 'instant',
			expose: READ_EXPOSE,
			input: exportInput,
			jsonSchema: objectSchema({
				artifact: { type: 'string', pattern: ARTIFACT_ID_PATTERN.source },
				version: { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
			}),
			async handler(input, context) {
				const owned = await deps.owned(input.artifact, context);
				if ('refusal' in owned) return owned.refusal;
				const { row } = owned;
				if (input.version === undefined) return kit.success(exportPackage(row.instance, row.files));
				const version = await store.get<StoredAppVersionV1>(
					ARTIFACT_VERSION_TABLE,
					artifactVersionRecordId(row.id, input.version)
				);
				if (!version || version.workspace !== workspace || version.artifact !== row.id)
					return fail(
						'APP_VERSION_NOT_FOUND',
						`The artifact has no version ${input.version}`,
						'List versions with app-version-list, or export the draft by leaving out version'
					);
				return kit.success(exportPackage(row.instance, version.files));
			},
		}
	);

	// ─── app-import (11.2) ──────────────────────────────────────────────────────

	const importInput = z.strictObject({
		files: z.record(z.string(), z.string()),
		title: z.optional(
			z.string().check(z.minLength(1), z.maxLength(ARTIFACT_LIMITS.maxTitleLength))
		),
	});
	const IMPORT_SPLIT =
		'Send the package in parts with app-import-chunk, each within loam.limits.inputBytes, then app-import-finish';

	const appImport = kit.define<typeof importInput, ImportResultV1>({
		name: 'app-import',
		title: 'Import app',
		description:
			"Make a new artifact from an exported package's files (its manifest, src/, README.md and tests/), renamed when its id is taken",
		category: 'builder',
		mutation: true,
		undoable: true,
		executionTime: 'fast',
		expose: WRITE_EXPOSE,
		input: importInput,
		jsonSchema: objectSchema(
			{
				files: FILES_JSON,
				title: { type: 'string', minLength: 1, maxLength: ARTIFACT_LIMITS.maxTitleLength },
			},
			['files']
		),
		handler: (input, context) =>
			deps.serial(async () => {
				const over = overInput(input, context, IMPORT_SPLIT);
				if (over) return over;
				const plan = await planImport(input.files, input.title);
				if ('refusal' in plan) return plan.refusal;
				return create(plan, context);
			}),
	});

	// ─── app-import-chunk and app-import-finish (D215) ──────────────────────────

	const importIdSchema = z.string().check(zRegex(IMPORT_ID_PATTERN));
	const IMPORT_ID_JSON: JsonSchema = { type: 'string', pattern: IMPORT_ID_PATTERN.source };

	/** The workspace's held imports: the caller's live ones, and every expired one, to drop (D215). */
	const heldImports = async (
		person: string,
		now: number
	): Promise<{ mine: ArtifactImportV1[]; expired: BatchOperation[] }> => {
		const rows = (await store.list<ArtifactImportV1>(ARTIFACT_IMPORT_TABLE)).data.filter(
			(row) => row.workspace === workspace
		);
		const expired: BatchOperation[] = [];
		const mine: ArtifactImportV1[] = [];
		for (const row of rows) {
			if (now - row.startedAt >= IMPORT_TTL_MS)
				expired.push({
					method: 'DELETE',
					path: `/${ARTIFACT_IMPORT_TABLE}/${encodeURIComponent(row.id)}`,
				});
			else if (row.person === person) mine.push(row);
		}
		return { mine, expired };
	};

	/** Drop what `ops` names, on a refusal too, so an expired import never outlives the next call by its hour (D215). */
	const sweep = async (ops: BatchOperation[]): Promise<void> => {
		if (ops.length === 0) return;
		const { summary } = await store.batch(ops);
		if (summary.failed > 0) throw new Error('The store could not drop unfinished imports');
	};

	const importNotFound = (importId: string): CommandResult<never> =>
		fail(
			'APP_IMPORT_NOT_FOUND',
			`No unfinished import '${importId}' of yours: it was never started, was finished, or expired after an hour`,
			'Start the import again with app-import-chunk at seq 1'
		);

	const chunkInput = z.strictObject({
		importId: importIdSchema,
		seq: z.number().check(z.int(), z.minimum(1)),
		files: z.record(z.string(), z.string()),
	});

	const appImportChunk = kit.define<
		typeof chunkInput,
		{ importId: string; seq: number; files: number; expiresAt: string }
	>({
		name: 'app-import-chunk',
		title: 'Send part of an app import',
		description:
			'Hold one part of a package for app-import-finish: parts numbered from 1, each within the input limit, kept for an hour',
		category: 'builder',
		mutation: true,
		undoable: false,
		executionTime: 'instant',
		expose: WRITE_EXPOSE,
		input: chunkInput,
		jsonSchema: objectSchema(
			{
				importId: IMPORT_ID_JSON,
				seq: { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
				files: FILES_JSON,
			},
			['importId', 'seq', 'files']
		),
		handler: (input, context) =>
			deps.serial(async () => {
				const over = overInput(
					input,
					context,
					'Send fewer files in this part, and the rest in the next app-import-chunk'
				);
				if (over) return over;
				const person = kit.personOf(context);
				const now = kit.callNow(context);
				const { mine, expired } = await heldImports(person, now);
				const held = mine.find((row) => row.importId === input.importId);
				const expected = (held?.seq ?? 0) + 1;
				const refuse = async (refusal: CommandResult<never>) => {
					await sweep(expired);
					return refusal;
				};
				if (input.seq !== expected) {
					if (!held) return refuse(importNotFound(input.importId));
					return refuse(
						fail(
							'APP_IMPORT_OUT_OF_ORDER',
							`Part ${input.seq} of import '${input.importId}' is out of order; part ${expected} is next`,
							`Send part ${expected} next`,
							{ expected }
						)
					);
				}
				if (!held && mine.length >= MAX_OPEN_IMPORTS)
					return refuse(
						fail(
							'APP_ARTIFACT_LIMIT',
							`You have ${mine.length} unfinished imports, the most held at once`,
							'Finish one with app-import-finish, or wait an hour for it to expire',
							{ limit: 'imports', max: MAX_OPEN_IMPORTS, actual: mine.length }
						)
					);
				const kept = keptFiles(input.files, held?.files);
				if ('refusal' in kept) return refuse(kept.refusal);
				const id = importRecordId(workspace, person, input.importId);
				const startedAt = held?.startedAt ?? now;
				const body: ArtifactImportV1 = {
					id,
					workspace,
					person,
					importId: input.importId,
					seq: input.seq,
					files: kept.files,
					startedAt,
				};
				const path = `/${ARTIFACT_IMPORT_TABLE}/${encodeURIComponent(id)}`;
				const { summary } = await store.batch([
					...expired,
					{ method: 'DELETE', path },
					{ method: 'PUT', path, body },
				]);
				if (summary.failed > 0)
					throw new Error(
						`The store could not hold part ${input.seq} of import '${input.importId}'`
					);
				return kit.success({
					importId: input.importId,
					seq: input.seq,
					files: Object.keys(kept.files).length,
					expiresAt: new Date(startedAt + IMPORT_TTL_MS).toISOString(),
				});
			}),
	});

	const finishInput = z.strictObject({ importId: importIdSchema });

	const appImportFinish = kit.define<typeof finishInput, ImportResultV1>({
		name: 'app-import-finish',
		title: 'Finish an app import',
		description:
			"Make a new artifact from an import's parts, as app-import does, renamed when its id is taken",
		category: 'builder',
		mutation: true,
		undoable: true,
		executionTime: 'fast',
		expose: WRITE_EXPOSE,
		input: finishInput,
		jsonSchema: objectSchema({ importId: IMPORT_ID_JSON }, ['importId']),
		handler: (input, context) =>
			deps.serial(async () => {
				const person = kit.personOf(context);
				const { mine, expired } = await heldImports(person, kit.callNow(context));
				const held = mine.find((row) => row.importId === input.importId);
				if (!held) {
					await sweep(expired);
					return importNotFound(input.importId);
				}
				const drop: BatchOperation = {
					method: 'DELETE',
					path: `/${ARTIFACT_IMPORT_TABLE}/${encodeURIComponent(held.id)}`,
				};
				const plan = await planImport(held.files, undefined);
				if ('refusal' in plan) {
					// A package refused stays refused, so its parts are dropped and its name can start again; a check
					// that could not load is the shell's, and keeps them for a retry.
					const transient = plan.refusal.error?.code === 'APP_CHECK_UNAVAILABLE';
					await sweep(transient ? expired : [...expired, drop]);
					if (transient || !plan.refusal.error) return plan.refusal;
					return {
						...plan.refusal,
						error: {
							...plan.refusal.error,
							suggestion: `${plan.refusal.error.suggestion ?? 'Correct the package'}; its parts are dropped, so send them again from seq 1`,
						},
					};
				}
				return create(plan, context, [...expired, drop]);
			}),
	});

	/**
	 * `app-import` asks an agent (section 6): a package it would refuse is refused before the person is asked, one over
	 * the input bound included, marked so the journal keeps none of its files (D215).
	 */
	const preflight = async (
		name: string,
		input: unknown,
		context: CommandContext
	): Promise<CommandResult<never> | undefined> => {
		if (name !== 'app-import' && name !== 'app-import-chunk') return undefined;
		const over = overInput(
			input,
			context,
			name === 'app-import'
				? IMPORT_SPLIT
				: 'Send fewer files in this part, and the rest in the next app-import-chunk'
		);
		if (over) return over;
		if (name !== 'app-import') return undefined;
		const parsed = importInput.safeParse(input);
		if (!parsed.success) return undefined;
		const plan = await planImport(parsed.data.files, parsed.data.title);
		return 'refusal' in plan ? plan.refusal : undefined;
	};

	return {
		commands: [
			appExport,
			appImport,
			appImportChunk,
			appImportFinish,
		] as unknown as ZodCommandDefinition[],
		preflight,
	};
}
