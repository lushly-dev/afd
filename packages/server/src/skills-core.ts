/**
 * @fileoverview Browser-safe core of the Skills over MCP extension (`io.modelcontextprotocol/skills`,
 * SEP-2640; `spec/mcp-resources.md`, S2 to S8).
 *
 * Shared by Node's synchronous {@link SkillCatalog} (`skills.ts`) and the browser-safe
 * `@lushly-dev/afd-server/direct-skills` subpath (`direct-skills.ts`), with zero `node:*` imports,
 * zero `Buffer` usage, and zero MCP SDK dependencies.
 */

import { parseFrontmatter } from './frontmatter.js';

/** The most files one skill may have, the extension's limit. */
export const MAX_SKILL_FILES = 512;

/** The most bytes one skill may have in total, `SKILL.md` included: 16 MiB. */
export const MAX_SKILL_BYTES = 16 * 1024 * 1024;

/** The `_meta` key a resource's digest goes under, set by the server (R6). */
export const DIGEST_META_KEY = 'dev.afd/digest';

/** The Skills extension's identifier, declared in `capabilities.extensions`. */
export const SKILLS_EXTENSION_ID = 'io.modelcontextprotocol/skills';

/** The MIME type of a directory child in `resources/directory/read` (S6). */
export const DIRECTORY_MIME_TYPE = 'inode/directory';

/**
 * One skill as the host gives it: a skill path and its files' bytes.
 *
 * The skill path is `/`-separated: optional prefix segments, then the skill's `name`
 * (`hello-greeting`, `acme/lint-rules`). Files are addressed by their path relative to the
 * skill's root (`SKILL.md`, `references/STYLE.md`); a string is stored as UTF-8. Nothing is
 * checked until the catalog is built.
 */
export interface Skill {
	path: string;
	files: Record<string, string | Uint8Array>;
}

/** Options of a skill catalog (`SkillCatalog` or `createDirectSkillCatalog`). */
export interface SkillCatalogOptions {
	/**
	 * Serve `resources/directory/read` for every directory of every skill and declare
	 * `directoryRead: true` (S6).
	 *
	 * @default false
	 */
	directoryRead?: boolean;
}

/** One file entry in a skill's `skills/list` / `skills/get` manifest (S3). */
export interface SkillManifestFile {
	uri: string;
	digest: string;
	size: number;
}

/** One skill entry returned by `skills/list` and `skills/get` (S3, S4). */
export interface SkillEntry {
	uri: string;
	frontmatter: Record<string, unknown>;
	resources: SkillManifestFile[];
}

/** One skill file entry returned by `resources/list` and `resources/directory/read` (S5). */
export interface SkillResource {
	uri: string;
	name: string;
	description?: string;
	mimeType: string;
	size: number;
	_meta: { [DIGEST_META_KEY]: string };
}

/** One subdirectory entry returned by `resources/directory/read` (S6). */
export interface SkillDirectoryEntry {
	uri: string;
	name: string;
	mimeType: typeof DIRECTORY_MIME_TYPE;
}

/** One `contents` item returned by `resources/read` for a skill file (R4, S5). */
export type SkillResourceContent =
	| { uri: string; mimeType: string; text: string }
	| { uri: string; mimeType: string; blob: string };

export interface CatalogFile {
	uri: string;
	path: string;
	bytes: Uint8Array;
	digest: string;
	mimeType: string;
	/** The `resources/list` item (S5). */
	resource: SkillResource;
}

export interface CatalogSkill {
	path: string;
	entry: SkillEntry;
	files: CatalogFile[];
}

export interface PreparedSkillFile {
	file: string;
	uri: string;
	bytes: Uint8Array;
	mimeType: string;
}

export interface PreparedSkill {
	path: string;
	name: string;
	description: string;
	frontmatter: Record<string, unknown>;
	skillUri: string;
	orderedFiles: PreparedSkillFile[];
}

export interface CatalogIndex {
	skills: readonly CatalogSkill[];
	files: Map<string, CatalogFile>;
	entries: Map<string, SkillEntry>;
	directories: Map<string, { skill: CatalogSkill; directory: string }>;
}

const utf8 = new TextEncoder();

function copyBytes(bytes: Uint8Array): Uint8Array {
	const copy = new Uint8Array(bytes.byteLength);
	copy.set(bytes);
	return copy;
}

/** Order two strings by their UTF-8 bytes (browser-safe, no `Buffer`). */
export function byBytes(left: string, right: string): number {
	const a = utf8.encode(left);
	const b = utf8.encode(right);
	const len = Math.min(a.length, b.length);
	for (let i = 0; i < len; i += 1) {
		const diff = (a[i] as number) - (b[i] as number);
		if (diff !== 0) return diff;
	}
	return a.length - b.length;
}

const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
/** Chunk size in bytes (multiple of 3) for fallback base64 encoding to bound temporary allocations. */
const BASE64_CHUNK_BYTES = 12_288;

/** Standard RFC 4648 base64 encoding with `=` padding (browser-safe, no `Buffer`). */
export function bytesToBase64(bytes: Uint8Array): string {
	const native = (bytes as Uint8Array & { toBase64?: () => string }).toBase64;
	if (typeof native === 'function') return native.call(bytes);
	const len = bytes.length;
	if (len === 0) return '';
	const parts: string[] = [];
	const codes = new Array<number>((BASE64_CHUNK_BYTES / 3) * 4);
	for (let start = 0; start < len; start += BASE64_CHUNK_BYTES) {
		const end = Math.min(start + BASE64_CHUNK_BYTES, len);
		let outIdx = 0;
		for (let i = start; i < end; i += 3) {
			const a = bytes[i] as number;
			const hasB = i + 1 < end;
			const hasC = i + 2 < end;
			const b = hasB ? (bytes[i + 1] as number) : 0;
			const c = hasC ? (bytes[i + 2] as number) : 0;
			const triple = (a << 16) | (b << 8) | c;
			codes[outIdx++] = BASE64_ALPHABET.charCodeAt((triple >>> 18) & 0x3f);
			codes[outIdx++] = BASE64_ALPHABET.charCodeAt((triple >>> 12) & 0x3f);
			codes[outIdx++] = hasB ? BASE64_ALPHABET.charCodeAt((triple >>> 6) & 0x3f) : 61;
			codes[outIdx++] = hasC ? BASE64_ALPHABET.charCodeAt(triple & 0x3f) : 61;
		}
		parts.push(String.fromCharCode(...(outIdx === codes.length ? codes : codes.slice(0, outIdx))));
	}
	return parts.join('');
}

/**
 * Encode one skill file as a `resources/read` `contents` item (R4, S5): `text` when the bytes are
 * valid UTF-8, otherwise `blob` in standard RFC 4648 base64.
 */
export function encodeSkillContent(
	uri: string,
	mimeType: string,
	bytes: Uint8Array
): SkillResourceContent {
	try {
		const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
		return { uri, mimeType, text };
	} catch {
		return { uri, mimeType, blob: bytesToBase64(bytes) };
	}
}

/** `sha256:` and the 64 lowercase hexadecimal characters of the SHA-256 of `bytes` via WebCrypto (R6). */
export async function sha256DigestWebCrypto(bytes: Uint8Array): Promise<string> {
	const subtle = globalThis.crypto?.subtle;
	if (!subtle) {
		throw new Error('WebCrypto crypto.subtle is required to compute skill digests');
	}
	const copy = new Uint8Array(bytes.byteLength);
	copy.set(bytes);
	const hash = new Uint8Array(await subtle.digest('SHA-256', copy.buffer));
	let hex = '';
	for (let i = 0; i < hash.length; i += 1) {
		hex += (hash[i] as number).toString(16).padStart(2, '0');
	}
	return `sha256:${hex}`;
}

/** Whether `text` follows the Agent Skills character rule for a name (S2). */
function isName(text: string): boolean {
	return text.length >= 1 && text.length <= 64 && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(text);
}

const MIME_TYPES: Record<string, string> = {
	md: 'text/markdown',
	txt: 'text/plain',
	json: 'application/json',
	yaml: 'application/yaml',
	yml: 'application/yaml',
	toml: 'application/toml',
	csv: 'text/csv',
	html: 'text/html',
	css: 'text/css',
	js: 'text/javascript',
	mjs: 'text/javascript',
	ts: 'text/x-typescript',
	py: 'text/x-python',
	sh: 'text/x-shellscript',
	svg: 'image/svg+xml',
	png: 'image/png',
	jpg: 'image/jpeg',
	jpeg: 'image/jpeg',
	gif: 'image/gif',
	pdf: 'application/pdf',
};

/** The MIME type of a skill file by its suffix, compared case-insensitively (S5). */
export function skillMimeType(path: string): string {
	const dot = path.lastIndexOf('.');
	const suffix = dot < 0 ? '' : path.slice(dot + 1).toLowerCase();
	return Object.hasOwn(MIME_TYPES, suffix)
		? (MIME_TYPES[suffix] as string)
		: 'application/octet-stream';
}

/** Whether `text` is well-formed UTF-16, so it has a UTF-8 form. */
function isWellFormed(text: string): boolean {
	return text.isWellFormed();
}

const HEX_PAIR = /^[0-9A-Fa-f]{2}/;
const UNRESERVED_CHAR = /^[A-Za-z0-9\-._~]$/;

/** Percent-encode characters RFC 3986 never allows literally (controls, space, non-ASCII, etc.). */
function encodeNotInUri(value: string): string {
	let out = '';
	for (const byte of utf8.encode(value)) {
		if (
			byte <= 0x20 ||
			byte >= 0x7f ||
			byte === 0x22 ||
			byte === 0x3c ||
			byte === 0x3e ||
			byte === 0x5c ||
			byte === 0x5e ||
			byte === 0x60 ||
			byte === 0x7b ||
			byte === 0x7c ||
			byte === 0x7d
		) {
			out += `%${byte.toString(16).toUpperCase().padStart(2, '0')}`;
		} else {
			out += String.fromCharCode(byte);
		}
	}
	return out;
}

/**
 * RFC 3986 §6.2.2 percent-encoding normalization: decode percent-encoded unreserved characters
 * (`ALPHA / DIGIT / "-" / "." / "_" / "~"`) and uppercase hex digits of other escapes, leaving
 * reserved delimiters encoded.
 */
function normalizePercentEncoding(value: string): string {
	const encoded = encodeNotInUri(value);
	const first = encoded.indexOf('%');
	if (first < 0) return encoded;
	let out = encoded.slice(0, first);
	for (const part of encoded.slice(first + 1).split('%')) {
		if (part.length >= 2 && HEX_PAIR.test(part)) {
			const hex = part.slice(0, 2);
			const ch = String.fromCharCode(Number.parseInt(hex, 16));
			out += UNRESERVED_CHAR.test(ch) ? ch : `%${hex.toUpperCase()}`;
			out += part.slice(2);
		} else {
			out += `%${part}`;
		}
	}
	return out;
}

/**
 * Comparison key for a skill file URI under `skillUri`'s directory after RFC 3986 §6.2.2
 * normalization (S2 manifest boundary). Returns `undefined` when resolving `.` and `..` segments
 * before `?` or `#` leaves the skill's directory or ends on an empty, `.`, or `..` segment.
 */
function manifestResourceKey(skillUri: string, resourceUri: string): string | undefined {
	if (!skillUri.endsWith('SKILL.md')) return undefined;
	const root = normalizePercentEncoding(skillUri.slice(0, -'SKILL.md'.length));
	const normalized = normalizePercentEncoding(resourceUri);
	if (!normalized.startsWith(root)) return undefined;
	const relative = normalized.slice(root.length);
	const cut = relative.search(/[?#]/);
	const path = cut < 0 ? relative : relative.slice(0, cut);
	const suffix = cut < 0 ? '' : relative.slice(cut);
	const segments = path.split('/');
	const file = segments.pop();
	if (file === undefined || file === '' || file === '.' || file === '..') return undefined;
	const resolved: string[] = [];
	for (const segment of segments) {
		if (segment === '.') continue;
		if (segment === '..') {
			if (resolved.length === 0) return undefined;
			resolved.pop();
		} else {
			resolved.push(segment);
		}
	}
	resolved.push(file);
	return `${resolved.join('/')}${suffix}`;
}

/** Validate one skill against S2 and prepare its sorted, byte-copied files before hashing. */
export function prepareSkill(skill: Skill): PreparedSkill {
	const { path } = skill;
	const fail = (rule: string) => new Error(`skill "${path}": ${rule}`);
	if (typeof path !== 'string' || path === '') throw fail('the skill path is empty');
	if (!isWellFormed(path)) throw fail('the skill path is not valid UTF-8');
	const segments = path.split('/');
	const last = segments[segments.length - 1] as string;
	const bad = segments.find((segment) => !isName(segment));
	if (bad !== undefined) {
		throw fail(
			`the skill path segment "${bad}" must be 1 to 64 characters of a-z, 0-9 and -, not starting or ending with -, with no --`
		);
	}
	const given = Object.entries(skill.files ?? {});
	if (given.length > MAX_SKILL_FILES) throw fail(`has more than ${MAX_SKILL_FILES} files`);
	let total = 0;
	const staged: Array<{ file: string; bytes: Uint8Array; owned: boolean }> = [];
	for (const [file, content] of given) {
		if (
			file === '' ||
			!isWellFormed(file) ||
			file.split('/').some((segment) => segment === '' || segment === '.' || segment === '..')
		) {
			throw fail(
				`the file path "${file}" must be relative and "/"-separated, valid UTF-8, with no empty, "." or ".." segment`
			);
		}
		if (typeof content === 'string') {
			if (!isWellFormed(content)) {
				throw fail(`the file "${file}" must hold a string of well-formed text or a Uint8Array`);
			}
			const encoded = utf8.encode(content);
			total += encoded.byteLength;
			if (total > MAX_SKILL_BYTES) throw fail(`has more than ${MAX_SKILL_BYTES} bytes`);
			staged.push({ file, bytes: encoded, owned: true });
		} else if (content instanceof Uint8Array) {
			total += content.byteLength;
			if (total > MAX_SKILL_BYTES) throw fail(`has more than ${MAX_SKILL_BYTES} bytes`);
			staged.push({ file, bytes: content, owned: false });
		} else {
			throw fail(`the file "${file}" must hold a string of well-formed text or a Uint8Array`);
		}
	}
	const files = staged.map(({ file, bytes, owned }) => ({
		file,
		bytes: owned ? bytes : copyBytes(bytes),
	}));

	const skillMd = files.find(({ file }) => file === 'SKILL.md');
	if (!skillMd) throw fail('has no SKILL.md at its root');
	let text: string;
	try {
		text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(skillMd.bytes);
	} catch {
		throw fail('SKILL.md is not valid UTF-8');
	}
	let frontmatter: Record<string, unknown>;
	try {
		frontmatter = parseFrontmatter(text);
	} catch (error) {
		throw fail(`SKILL.md: ${(error as Error).message}`);
	}
	const { name, description } = frontmatter;
	if (typeof name !== 'string') throw fail('the frontmatter needs a string "name"');
	if (!isName(name)) {
		throw fail(
			`the name "${name}" must be 1 to 64 characters of a-z, 0-9 and -, not starting or ending with -, with no --`
		);
	}
	if (name !== last) {
		throw fail(`the name "${name}" must equal the last segment of the skill path, "${last}"`);
	}
	if (typeof description !== 'string' || description === '' || [...description].length > 1024) {
		throw fail('the frontmatter needs a "description" of 1 to 1,024 characters');
	}

	// `SKILL.md` first, then the others in ascending order of their paths' UTF-8 bytes.
	const ordered = [
		skillMd,
		...files.filter((item) => item !== skillMd).sort((a, b) => byBytes(a.file, b.file)),
	];
	const prefix = `skill://${path}/`;
	const skillUri = `${prefix}SKILL.md`;
	const seenKeys = new Set<string>();
	const orderedFiles: PreparedSkillFile[] = ordered.map(({ file, bytes }) => {
		const uri = `${prefix}${file}`;
		const key = manifestResourceKey(skillUri, uri);
		if (key === undefined) {
			throw fail(`resource ${uri} does not identify a file within the directory of ${skillUri}`);
		}
		if (seenKeys.has(key)) {
			throw fail(`skill manifest lists ${uri} twice`);
		}
		seenKeys.add(key);
		return { file, uri, bytes, mimeType: skillMimeType(file) };
	});
	return { path, name, description, frontmatter, skillUri, orderedFiles };
}

/** Every directory of a skill's file paths: the root (empty) and each subdirectory on the way to a file. */
function directoriesOfPaths(paths: readonly string[]): Set<string> {
	const directories = new Set<string>(['']);
	for (const filePath of paths) {
		let end = filePath.indexOf('/');
		while (end >= 0) {
			directories.add(filePath.slice(0, end));
			end = filePath.indexOf('/', end + 1);
		}
	}
	return directories;
}

/** Validate a list of skills against all S2 per-skill and catalog-wide rules before hashing. */
export function prepareCatalog(skills: readonly Skill[]): PreparedSkill[] {
	const prepared: PreparedSkill[] = [];
	const names = new Set<string>();
	const paths = new Set<string>();
	for (const skill of skills) {
		const checked = prepareSkill(skill);
		if (paths.has(checked.path)) {
			throw new Error(`skill "${checked.path}": the skill path is used twice`);
		}
		paths.add(checked.path);
		if (names.has(checked.name)) {
			throw new Error(
				`skill "${checked.path}": the name "${checked.name}" is used by another skill (names are unique in a catalog, even under different prefixes)`
			);
		}
		names.add(checked.name);
		prepared.push(checked);
	}
	const fileUris = new Set<string>();
	const dirUris = new Set<string>();
	for (const skill of prepared) {
		for (const file of skill.orderedFiles) {
			if (fileUris.has(file.uri)) {
				throw new Error(
					`skill "${skill.path}": the URI ${file.uri} is also served by another skill`
				);
			}
			fileUris.add(file.uri);
		}
		for (const directory of directoriesOfPaths(skill.orderedFiles.map((file) => file.file))) {
			const uri = directory === '' ? `skill://${skill.path}` : `skill://${skill.path}/${directory}`;
			if (dirUris.has(uri)) {
				throw new Error(
					`skill "${skill.path}": the directory ${uri} is also a directory of another skill`
				);
			}
			dirUris.add(uri);
		}
	}
	for (const uri of dirUris) {
		if (fileUris.has(uri)) throw new Error(`${uri} is both a skill file and a skill directory`);
	}
	return prepared;
}

/** Combine a validated {@link PreparedSkill} with its computed file digests into a {@link CatalogSkill}. */
export function finalizeSkill(prepared: PreparedSkill, digests: readonly string[]): CatalogSkill {
	const catalogFiles: CatalogFile[] = prepared.orderedFiles.map(
		({ file, uri, bytes, mimeType }, i) => {
			const digest = digests[i] as string;
			const resource: SkillResource = {
				uri,
				name: file === 'SKILL.md' ? prepared.name : file,
				...(file === 'SKILL.md' && { description: prepared.description }),
				mimeType,
				size: bytes.length,
				_meta: { [DIGEST_META_KEY]: digest },
			};
			return { uri, path: file, bytes, digest, mimeType, resource };
		}
	);
	const entry: SkillEntry = {
		uri: prepared.skillUri,
		frontmatter: prepared.frontmatter,
		resources: catalogFiles.map(({ uri, digest, bytes }) => ({ uri, digest, size: bytes.length })),
	};
	return { path: prepared.path, entry, files: catalogFiles };
}

/** Build lookup maps for a finalized list of skills already checked by {@link prepareCatalog}. */
export function indexCatalog(built: readonly CatalogSkill[]): CatalogIndex {
	const files = new Map<string, CatalogFile>();
	const entries = new Map<string, SkillEntry>();
	const directories = new Map<string, { skill: CatalogSkill; directory: string }>();
	for (const skill of built) {
		entries.set(skill.entry.uri, skill.entry);
		for (const file of skill.files) {
			files.set(file.uri, file);
		}
		for (const directory of directoriesOfPaths(skill.files.map((file) => file.path))) {
			const uri = directory === '' ? `skill://${skill.path}` : `skill://${skill.path}/${directory}`;
			directories.set(uri, { skill, directory });
		}
	}
	return { skills: built, files, entries, directories };
}

/** List direct children of a skill directory in UTF-8 byte order of each child's own name (S6). */
export function listDirectoryChildren(
	found: { skill: CatalogSkill; directory: string },
	uri: string
): Array<SkillResource | SkillDirectoryEntry> {
	const prefix = found.directory === '' ? '' : `${found.directory}/`;
	const children = new Map<string, SkillResource | SkillDirectoryEntry>();
	for (const file of found.skill.files) {
		if (!file.path.startsWith(prefix)) continue;
		const rest = file.path.slice(prefix.length);
		const slash = rest.indexOf('/');
		if (slash < 0) children.set(rest, file.resource);
		else {
			const subdirectory = rest.slice(0, slash);
			if (!children.has(subdirectory)) {
				children.set(subdirectory, {
					uri: `${uri}/${subdirectory}`,
					name: subdirectory,
					mimeType: DIRECTORY_MIME_TYPE,
				});
			}
		}
	}
	return [...children.entries()].sort(([a], [b]) => byBytes(a, b)).map(([, child]) => child);
}
