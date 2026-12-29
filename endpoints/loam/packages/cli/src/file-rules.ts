/**
 * @fileoverview The rules `path-inside-root` and `files` of spec/plugin-manifest.md, over a map of
 * files rather than a disk, so `checkApp` stays pure. Also Loam's built files: `native.entry`,
 * `view.handlers` and `ui.resources[].path`, and Loam's skill content rules (phase 8, 2.2). No Node.js builtin.
 */

import { parseFrontmatter } from '@lushly-dev/afd-server/direct-skills';
import { skillResourceKey } from '@lushly-dev/loam-deployment/skill-uri';

/**
 * `value` without its trailing `/`s, as `value.replace(/\/+$/, '')` gave it, in linear time: that pattern backtracks
 * polynomially on a long run of `/` not at the end (#3358). `@lushly-dev/loam-deployment` keeps the same helper; this
 * copy keeps the module free of Node.js builtins.
 */
export function withoutTrailingSlashes(value: string): string {
	let end = value.length;
	while (end > 0 && value.charCodeAt(end - 1) === 0x2f) end--;
	return value.slice(0, end);
}

/** A package's files as data. Paths are relative to the root, so `../x` is beside it. */
export interface AppTree {
	files: Readonly<Record<string, string>>;
	/** A link's path to its target, relative to the link's directory, as on disk. */
	symlinks: Readonly<Record<string, string>>;
	/** Paths whose raw bytes failed strict UTF-8 decoding when read from disk. */
	invalidUtf8?: ReadonlySet<string>;
	/** Exact byte lengths on disk, keyed by relative path, when read from disk. */
	fileSizes?: Readonly<Record<string, number>>;
}

export interface FileFinding {
	code: string;
	pointer: string;
	message: string;
	suggestion: string;
}

type Json = Record<string, unknown>;

/** A symlink cycle stops here, as the operating system's own limit does. */
const MAX_LINK_HOPS = 40;
const DRIVE = /^[A-Za-z]:/;
const LEAVES = 'Keep the path inside the plugin root: it is a symbolic link that leaves it.';
const OUTSIDE = 'Keep the path inside the plugin root.';
const DANGLING = 'The path is a symbolic link to nothing; fix or remove it.';

/** Stands in for a schema that could not be read, so its one refusal is all the author sees. */
const PLACEHOLDER = { type: 'object', additionalProperties: false };

interface Resolved {
	path: string;
	linked: boolean;
}

// File and link names can also be Object.prototype keys.
export function pathEntry(
	entries: Readonly<Record<string, string>>,
	path: string
): string | undefined {
	return Object.hasOwn(entries, path) ? entries[path] : undefined;
}

/** Follows every link on the way, as `realpath` does. Undefined when a cycle never ends. */
function resolve(path: string, symlinks: AppTree['symlinks']): Resolved | undefined {
	let pending = path.split('/');
	const done: string[] = [];
	let linked = false;
	let hops = 0;
	while (pending.length > 0) {
		const part = pending.shift() as string;
		if (part === '' || part === '.') continue;
		if (part === '..') {
			if (done.length > 0 && done.at(-1) !== '..') done.pop();
			else done.push('..');
			continue;
		}
		const target = pathEntry(symlinks, [...done, part].join('/'));
		if (target === undefined) {
			done.push(part);
			continue;
		}
		linked = true;
		hops += 1;
		if (hops > MAX_LINK_HOPS) return undefined;
		// An absolute target is outside by definition; `readAppTree` rewrites those it can place.
		if (target.startsWith('/') || DRIVE.test(target)) return { path: '../<absolute>', linked };
		pending = [...target.split('/'), ...pending];
	}
	return { path: done.join('/'), linked };
}

/** A manifest's path as a package names it: no `./`, doubled or trailing `/`. Links on the way keep their names. */
export const packedPath = (path: string): string => (resolve(path, {}) as Resolved).path;

function exists(tree: AppTree, path: string): boolean {
	if (path === '') return true;
	if (pathEntry(tree.files, path) !== undefined) return true;
	const prefix = `${path}/`;
	return Object.keys(tree.files).some((file) => file.startsWith(prefix));
}

const isOutside = (path: string): boolean => path === '..' || path.startsWith('../');

function escapeFinding(pointer: string, suggestion: string): FileFinding {
	return {
		code: 'MANIFEST_PATH_ESCAPE',
		pointer,
		message: 'This path does not stay inside the plugin root.',
		suggestion,
	};
}

function missingFinding(pointer: string, message: string, suggestion: string): FileFinding {
	return { code: 'MANIFEST_FILE_MISSING', pointer, message, suggestion };
}

/** `path-inside-root`. A resolved path that exists, or nothing: the caller decides what absence is. */
function checkPath(
	tree: AppTree,
	path: string,
	pointer: string
): { resolved: Resolved } | { finding: FileFinding } {
	if (DRIVE.test(path)) return { finding: escapeFinding(pointer, OUTSIDE) };
	const resolved = resolve(path, tree.symlinks);
	if (!resolved) return { finding: escapeFinding(pointer, DANGLING) };
	if (resolved.linked && !exists(tree, resolved.path)) {
		return { finding: escapeFinding(pointer, DANGLING) };
	}
	if (isOutside(resolved.path)) {
		return { finding: escapeFinding(pointer, resolved.linked ? LEAVES : OUTSIDE) };
	}
	return { resolved };
}

/**
 * The core's `jsonPath`, which the reader cannot apply: it sees the schema that replaced the path.
 * Held equal to the core by a test.
 */
export const JSON_PATH = /^[^/\\\0][^\\\0]*\.json$/;
export const DOT_DOT_SEGMENT = /(^|\/)\.\.(\/|$)/;

function readSchema(
	tree: AppTree,
	path: string,
	pointer: string
): { schema: unknown } | { finding: FileFinding } {
	if (DOT_DOT_SEGMENT.test(path) || path.startsWith('/')) {
		return { finding: escapeFinding(pointer, OUTSIDE) };
	}
	if (!JSON_PATH.test(path)) {
		return {
			finding: {
				code: 'MANIFEST_INVALID',
				pointer,
				message: `\`${path}\` is not a relative path to a JSON file.`,
				suggestion: 'Name a `.json` file relative to the plugin root, with `/` between its parts.',
			},
		};
	}
	const checked = checkPath(tree, path, pointer);
	if ('finding' in checked) return checked;
	const text = pathEntry(tree.files, checked.resolved.path);
	if (text === undefined) {
		return {
			finding: missingFinding(
				pointer,
				`\`${path}\` does not exist.`,
				'Add the file, or correct the path.'
			),
		};
	}
	let schema: unknown;
	try {
		schema = JSON.parse(text);
	} catch {
		return {
			finding: missingFinding(pointer, `\`${path}\` is not JSON.`, 'The file must hold JSON.'),
		};
	}
	if (typeof schema !== 'object' || schema === null || Array.isArray(schema)) {
		return {
			finding: missingFinding(
				pointer,
				`\`${path}\` does not hold an object.`,
				'The file must hold a JSON Schema object.'
			),
		};
	}
	return { schema };
}

function skillFindings(tree: AppTree, path: string, pointer: string): FileFinding[] {
	const checked = checkPath(tree, path, pointer);
	if ('finding' in checked) return [checked.finding];
	const manifest = resolve(`${withoutTrailingSlashes(path)}/SKILL.md`, tree.symlinks);
	if (manifest && !isOutside(manifest.path) && pathEntry(tree.files, manifest.path) !== undefined)
		return [];
	return [
		missingFinding(
			pointer,
			`\`${path}\` is not a directory holding \`SKILL.md\`.`,
			'Add SKILL.md to the skill directory.'
		),
	];
}

const list = (value: unknown): Json[] =>
	Array.isArray(value)
		? value.filter((item): item is Json => typeof item === 'object' && item !== null)
		: [];

const table = (value: unknown): Json =>
	typeof value === 'object' && value !== null ? (value as Json) : {};

/**
 * Runs both rules over the paths the core names, and returns the manifest with each schema path
 * replaced by the schema it names, the only form `readManifest` takes.
 */
export function inlineSchemas(
	raw: unknown,
	tree: AppTree
): { inlined: Json; findings: FileFinding[] } {
	const inlined = structuredClone(table(raw));
	const findings: FileFinding[] = [];
	const inlineKey = (holder: Json, key: string, pointer: string): void => {
		const path = holder[key];
		if (typeof path !== 'string') return;
		const read = readSchema(tree, path, `${pointer}/${key}`);
		if ('finding' in read) {
			findings.push(read.finding);
			holder[key] = { ...PLACEHOLDER };
		} else holder[key] = read.schema;
	};
	for (const section of ['commands', 'pipelines']) {
		list(inlined[section]).forEach((entry, index) => {
			inlineKey(entry, 'input_schema', `/${section}/${index}`);
			inlineKey(entry, 'returns', `/${section}/${index}`);
		});
	}
	inlineKey(table(inlined.config), 'schema', '/config');
	// A document type's content schema, inlined as other schemas are (documents specification, 2.1).
	list(table(inlined.ui).documents).forEach((type, index) => {
		inlineKey(type, 'content_schema', `/ui/documents/${index}`);
	});
	// A specialist's input schema (phase 5 specification, 9.5), inlined with path-containment checks.
	list(inlined.agents).forEach((agent, index) => {
		inlineKey(agent, 'input_schema', `/agents/${index}`);
	});
	list(inlined.skills).forEach((skill, index) => {
		if (typeof skill.path === 'string') {
			findings.push(...skillFindings(tree, skill.path, `/skills/${index}/path`));
		}
	});
	return { inlined, findings };
}

/** Each path of Loam's built files in the manifest, by the pointer that names it. */
export function builtPaths(raw: unknown): Array<{ path: string; pointer: string }> {
	const manifest = table(raw);
	const found: Array<{ path: string; pointer: string }> = [];
	const add = (value: unknown, pointer: string): void => {
		if (typeof value === 'string') found.push({ path: value, pointer });
	};
	add(table(manifest.native).entry, '/native/entry');
	add(table(manifest.view).handlers, '/view/handlers');
	list(table(manifest.ui).resources).forEach((resource, index) => {
		add(resource.path, `/ui/resources/${index}/path`);
	});
	return found;
}

/** Inline code is not a reference, so it is removed before looking; a style's `@import` is one. */
function externalReferences(html: string): boolean {
	const bare = html
		.replace(/<!--[\s\S]*?-->/g, '')
		.replace(
			/(<script\b[^>]*>)[\s\S]*?<\/script\s*>/gi,
			(_match, open: string) => `${open}</script>`
		);
	const styles = [...bare.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style\s*>/gi)];
	if (styles.some(([, css]) => /@import\b/i.test(css as string))) return true;
	return (
		/<script\b[^>]*(?<![\w-])src\s*=/i.test(bare) ||
		/<link\b(?=[^>]*\brel\s*=\s*["']?[^"'>]*\bstylesheet)[^>]*>/i.test(bare)
	);
}

/**
 * Loam's built files: inside the root, and `ENTRY_NOT_BUILT` when not there yet. An HTML file that is
 * there is one file, since a view's frame has nothing else to load. A worker app's entries (`[view] runtime =
 * "worker"`, phase 7 specification, 5.3) are `.js` bundles a worker runs as one script, with no page to reference
 * anything, so the single-file rule is not theirs; what a worker may import is `app-check`'s rule in the shell (9).
 */
export function builtFileFindings(
	raw: unknown,
	tree: AppTree
): { refusals: FileFinding[]; warnings: FileFinding[] } {
	const refusals: FileFinding[] = [];
	const warnings: FileFinding[] = [];
	const worker = table(table(raw).view).runtime === 'worker';
	for (const { path, pointer } of builtPaths(raw)) {
		const checked = checkPath(tree, path, pointer);
		if ('finding' in checked) {
			refusals.push(checked.finding);
			continue;
		}
		const text = pathEntry(tree.files, checked.resolved.path);
		if (text === undefined) {
			warnings.push({
				code: 'ENTRY_NOT_BUILT',
				pointer,
				message: `\`${path}\` does not exist yet.`,
				suggestion: 'Build the app; `loam app pack` refuses a file that is not there.',
			});
		} else if (pointer !== '/native/entry' && !worker && externalReferences(text)) {
			refusals.push({
				code: 'VIEW_NOT_SINGLE_FILE',
				pointer,
				message: `\`${path}\` references an external script or stylesheet.`,
				suggestion:
					"Inline them with `singleFileHtml()` from `@lushly-dev/loam-cli/vite`: a view's frame loads nothing else.",
			});
		}
	}
	return { refusals, warnings };
}

const SKILL_FILE_MAX_BYTES = 65_536;
const SKILL_MAX_FILES = 16;
const SKILL_MAX_PER_APP = 8;
const SKILL_CATALOG_MAX_BYTES = 262_144;
const SKILL_NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const utf8Encoder = new TextEncoder();

function normalizeSkillDirPath(raw: string): string | undefined {
	if (raw.length === 0 || raw.includes('\0') || raw.includes('\\') || DRIVE.test(raw)) {
		return undefined;
	}
	if (raw.startsWith('/')) return undefined;
	let trimmed = withoutTrailingSlashes(raw);
	while (trimmed.startsWith('./')) trimmed = trimmed.slice(2);
	if (trimmed.length === 0) return undefined;
	const segments = trimmed.split('/');
	if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
		return undefined;
	}
	return segments.join('/');
}

/**
 * Loam's skill content rules (phase 8 specification, 2.2, T3–T4), pure over `AppTree` so `checkApp`
 * stays browser-safe: refuses any symlink on or inside a skill directory, invalid UTF-8, byte/count
 * limits (64 KiB/file, 16 files/skill, 8 skills/app, 256 KiB total), and AFD `SkillCatalog`
 * frontmatter and relative resource URI rules.
 */
export function skillContentFindings(raw: unknown, tree: AppTree): FileFinding[] {
	const skills = list(table(raw).skills);
	if (skills.length === 0) return [];
	const findings: FileFinding[] = [];
	if (skills.length > SKILL_MAX_PER_APP) {
		findings.push({
			code: 'SKILL_LIMIT_EXCEEDED',
			pointer: '/skills',
			message: `This app declares ${skills.length} skills, exceeding the maximum of ${SKILL_MAX_PER_APP} skills per app.`,
			suggestion: `Declare at most ${SKILL_MAX_PER_APP} \`[[skills]]\` entries per app.`,
		});
	}
	let totalBytes = 0;
	skills.forEach((skill, index) => {
		const rawPath = skill.path;
		if (typeof rawPath !== 'string') return;
		const pointer = `/skills/${index}/path`;
		const normalized = normalizeSkillDirPath(rawPath);
		if (normalized === undefined) return;

		// Reject any symlink on any path component of `skill.path` or inside the skill directory.
		const segments = normalized.split('/');
		let prefix = '';
		for (const segment of segments) {
			prefix = prefix ? `${prefix}/${segment}` : segment;
			if (Object.hasOwn(tree.symlinks, prefix)) {
				findings.push({
					code: 'SKILL_SYMLINK_REFUSED',
					pointer,
					message: `\`${rawPath}\` traverses a symbolic link at \`${prefix}\`, which is refused for skill directories.`,
					suggestion: 'Replace symbolic links in the skill directory with regular files.',
				});
				return;
			}
		}
		const dirPrefix = `${normalized}/`;
		const nestedLink = Object.keys(tree.symlinks).find((link) => link.startsWith(dirPrefix));
		if (nestedLink !== undefined) {
			findings.push({
				code: 'SKILL_SYMLINK_REFUSED',
				pointer,
				message: `Skill directory \`${normalized}\` contains a symbolic link at \`${nestedLink.slice(dirPrefix.length)}\`.`,
				suggestion: 'Replace symbolic links in skill directories with regular files.',
			});
			return;
		}

		// Collect every file inside the skill directory (including any flagged invalid UTF-8).
		const allPaths = new Set<string>();
		for (const file of Object.keys(tree.files)) {
			if (file.startsWith(dirPrefix)) allPaths.add(file);
		}
		if (tree.invalidUtf8) {
			for (const file of tree.invalidUtf8) {
				if (file.startsWith(dirPrefix)) allPaths.add(file);
			}
		}
		if (allPaths.size === 0) return;

		if (allPaths.size > SKILL_MAX_FILES) {
			findings.push({
				code: 'SKILL_LIMIT_EXCEEDED',
				pointer,
				message: `Skill \`${normalized}\` has ${allPaths.size} files, exceeding the maximum of ${SKILL_MAX_FILES} files per skill.`,
				suggestion: `Keep at most ${SKILL_MAX_FILES} files in each skill directory.`,
			});
			return;
		}

		const relFiles: string[] = [];
		for (const full of [...allPaths].sort()) {
			const rel = full.slice(dirPrefix.length);
			relFiles.push(rel);
			const text = tree.files[full];
			if (tree.invalidUtf8?.has(full) || (text !== undefined && !text.isWellFormed())) {
				findings.push({
					code: 'SKILL_INVALID_UTF8',
					pointer,
					message: `Skill file \`${full}\` is not valid UTF-8.`,
					suggestion: 'Encode every skill file as valid UTF-8 text.',
				});
				return;
			}
			const bytes =
				tree.fileSizes?.[full] ?? (text !== undefined ? utf8Encoder.encode(text).byteLength : 0);
			if (bytes > SKILL_FILE_MAX_BYTES) {
				findings.push({
					code: 'SKILL_LIMIT_EXCEEDED',
					pointer,
					message: `Skill file \`${full}\` is ${bytes} bytes, exceeding the ${SKILL_FILE_MAX_BYTES}-byte (64 KiB) limit.`,
					suggestion: 'Keep every skill file at or under 64 KiB.',
				});
				return;
			}
			totalBytes += bytes;
		}

		const skillMdText = tree.files[`${dirPrefix}SKILL.md`];
		if (skillMdText === undefined) return;

		const lastSegment = segments[segments.length - 1] as string;
		let frontmatter: Record<string, unknown>;
		try {
			frontmatter = parseFrontmatter(skillMdText);
		} catch (error) {
			findings.push({
				code: 'SKILL_FRONTMATTER_INVALID',
				pointer,
				message: `\`${dirPrefix}SKILL.md\` frontmatter is invalid: ${error instanceof Error ? error.message : String(error)}.`,
				suggestion:
					'Give `SKILL.md` YAML frontmatter with `name` matching the skill name and a 1–1,024 character `description`.',
			});
			return;
		}
		const fmName = frontmatter.name;
		const fmDesc = frontmatter.description;
		const expectedName = typeof skill.name === 'string' ? skill.name : lastSegment;
		if (
			typeof fmName !== 'string' ||
			fmName.length < 1 ||
			fmName.length > 64 ||
			!SKILL_NAME_RE.test(fmName) ||
			fmName !== lastSegment ||
			fmName !== expectedName
		) {
			findings.push({
				code: 'SKILL_FRONTMATTER_INVALID',
				pointer,
				message: `\`${dirPrefix}SKILL.md\` frontmatter \`name\` must match \`${expectedName}\`.`,
				suggestion: `Set \`name: ${expectedName}\` in \`${dirPrefix}SKILL.md\` frontmatter.`,
			});
			return;
		}
		if (typeof fmDesc !== 'string' || fmDesc.length === 0 || [...fmDesc].length > 1024) {
			findings.push({
				code: 'SKILL_FRONTMATTER_INVALID',
				pointer,
				message: `\`${dirPrefix}SKILL.md\` frontmatter needs a \`description\` of 1 to 1,024 characters.`,
				suggestion:
					'Add a non-empty `description` string (at most 1,024 characters) to `SKILL.md` frontmatter.',
			});
			return;
		}

		const seenKeys = new Set<string>();
		for (const rel of relFiles) {
			const key = skillResourceKey(fmName, rel);
			if (key === undefined || seenKeys.has(key)) {
				findings.push({
					code: 'SKILL_FRONTMATTER_INVALID',
					pointer,
					message: `Skill resource path \`${rel}\` is invalid or duplicates another normalized resource URI.`,
					suggestion: 'Use distinct, clean relative file paths inside the skill directory.',
				});
				return;
			}
			seenKeys.add(key);
		}
	});

	if (totalBytes > SKILL_CATALOG_MAX_BYTES) {
		findings.push({
			code: 'SKILL_LIMIT_EXCEEDED',
			pointer: '/skills',
			message: `This app's skills total ${totalBytes} bytes, exceeding the ${SKILL_CATALOG_MAX_BYTES}-byte (256 KiB) catalog limit.`,
			suggestion: 'Reduce skill file sizes so the catalog stays at or under 256 KiB.',
		});
	}
	return findings;
}
