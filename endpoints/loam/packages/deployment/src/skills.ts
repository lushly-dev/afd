/**
 * @fileoverview Pre-copy validation, deduplication, and desktop `skills-index.json` generation for
 * declared app `[[skills]]` directories (phase 8 specification, 2.2 and T3–T4; D241).
 *
 * Every path component leading into or inside a declared skill directory is checked with `lstat`
 * (and regular files are opened with `O_NOFOLLOW` on POSIX) so no symbolic link — internal or
 * escaping — is ever followed. Every file is read as bounded raw bytes, validated as strict UTF-8,
 * measured by `byteLength`, and validated against AFD's `SkillCatalog` frontmatter and URI rules.
 */

import { createHash } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { lstat, open, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { parseFrontmatter } from '@lushly-dev/afd-server/direct-skills';
import type { ManifestV5 } from '@lushly-dev/loam-manifest';
import { skillResourceKey } from './skill-uri.js';
import { OUTPUT_MARKER, withoutTrailingSlashes } from './tree.js';

/** Maximum bytes per skill file (64 KiB). */
export const SKILL_FILE_MAX_BYTES = 65_536;

/** Maximum files per skill directory. */
export const SKILL_MAX_FILES = 16;

/** Maximum `[[skills]]` entries per app manifest. */
export const SKILL_MAX_PER_APP = 8;

/** Maximum total emitted catalog bytes across all admitted skills (256 KiB). */
export const SKILL_CATALOG_MAX_BYTES = 262_144;

/** Host-generated desktop skill index filename at the root of an app package. */
export const SKILLS_INDEX_FILE = 'skills-index.json';

/** Schema version of `skills-index.json`. */
export const SKILLS_INDEX_VERSION = 1;

export interface SkillFinding {
	code: string;
	key: string;
	message: string;
	suggestion: string;
}

export interface ValidatedSkillFile {
	/** Relative `/`-separated path inside the skill directory (e.g. `SKILL.md`, `references/guide.md`). */
	readonly path: string;
	/** Exact raw UTF-8 bytes read from disk. */
	readonly bytes: Uint8Array;
}

export interface ValidatedSkill {
	/** Skill name declared in `[[skills]].name` (matches frontmatter `name` and last segment of `path`). */
	readonly name: string;
	/** Normalized `/`-separated relative path inside the app package (no leading `./`, no trailing `/`). */
	readonly path: string;
	/** Files inside the skill directory, sorted in ascending UTF-8 byte order by relative path. */
	readonly files: readonly ValidatedSkillFile[];
	/** Sum of `byteLength` across all files in this skill. */
	readonly totalBytes: number;
	/** Canonical SHA-256 hex digest over sorted `(relativePath, rawBytes)` pairs. */
	readonly digest: string;
}

export interface SkillsIndexEntry {
	name: string;
	path: string;
	files: string[];
}

export interface SkillsIndexV1 {
	version: typeof SKILLS_INDEX_VERSION;
	skills: SkillsIndexEntry[];
}

const DRIVE_PREFIX = /^[A-Za-z]:/;
const SKILL_NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

function validateSkillFrontmatterAndUris(
	skillName: string,
	normalizedPath: string,
	files: readonly ValidatedSkillFile[]
): string | undefined {
	const lastSegment = normalizedPath.split('/').at(-1);
	if (!SKILL_NAME_RE.test(skillName) || skillName.length > 64) {
		return `the name "${skillName}" must be 1 to 64 characters of a-z, 0-9 and -, not starting or ending with -, with no --`;
	}
	if (skillName !== lastSegment) {
		return `the name "${skillName}" must equal the last segment of the skill path, "${lastSegment ?? ''}"`;
	}
	const skillMd = files.find((file) => file.path === 'SKILL.md');
	if (!skillMd) return 'has no SKILL.md at its root';
	let text: string;
	try {
		text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(skillMd.bytes);
	} catch {
		return 'SKILL.md is not valid UTF-8';
	}
	let frontmatter: Record<string, unknown>;
	try {
		frontmatter = parseFrontmatter(text);
	} catch (error) {
		return `SKILL.md: ${error instanceof Error ? error.message : String(error)}`;
	}
	const { name, description } = frontmatter;
	if (typeof name !== 'string' || !SKILL_NAME_RE.test(name) || name.length > 64) {
		return 'the frontmatter needs a valid string "name"';
	}
	if (name !== skillName) {
		return `the frontmatter name "${name}" must equal "${skillName}"`;
	}
	if (
		typeof description !== 'string' ||
		description.length === 0 ||
		[...description].length > 1024
	) {
		return 'the frontmatter needs a "description" of 1 to 1,024 characters';
	}
	const seenKeys = new Set<string>();
	for (const file of files) {
		const key = skillResourceKey(skillName, file.path);
		if (key === undefined) {
			return `resource "${file.path}" does not identify a file within the skill directory`;
		}
		if (seenKeys.has(key)) {
			return `skill manifest lists "${file.path}" twice`;
		}
		seenKeys.add(key);
	}
	return undefined;
}

/** Ascending UTF-8 byte order comparator (matches `spec/mcp-resources.md` S3 and Rust `str::cmp`). */
export function compareUtf8(left: string, right: string): number {
	return Buffer.compare(Buffer.from(left, 'utf8'), Buffer.from(right, 'utf8'));
}

/** Whether `name` is reserved for Loam's shell skills (`use-loam` or `loam-*`). */
export function isReservedSkillName(name: string): boolean {
	return name === 'use-loam' || name.startsWith('loam-');
}

/**
 * Normalizes a manifest `skills[].path` to clean `/`-separated relative segments with no leading
 * `./`, no trailing `/`, and no empty, `.`, `..`, backslash, NUL, or drive-letter segments.
 * Returns `undefined` when the path is invalid or attempts traversal.
 */
export function normalizeSkillRelPath(raw: string): string | undefined {
	if (raw.length === 0 || raw.includes('\0') || raw.includes('\\') || DRIVE_PREFIX.test(raw)) {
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

/** Strict UTF-8 validation from raw bytes (`fatal: true`). */
function isValidStrictUtf8(bytes: Uint8Array): boolean {
	try {
		const decoder = new TextDecoder('utf-8', { fatal: true });
		decoder.decode(bytes);
		return true;
	} catch {
		return false;
	}
}

/** Canonical SHA-256 hex digest over sorted `(path, bytes)` entries with unambiguous length framing. */
export function skillContentDigest(files: readonly ValidatedSkillFile[]): string {
	const hash = createHash('sha256');
	const sorted = [...files].sort((a, b) => compareUtf8(a.path, b.path));
	for (const file of sorted) {
		const pathBytes = Buffer.from(file.path, 'utf8');
		hash.update(`${pathBytes.byteLength}:`);
		hash.update(pathBytes);
		hash.update(`:${file.bytes.byteLength}:`);
		hash.update(file.bytes);
		hash.update('\n');
	}
	return hash.digest('hex');
}

/** Opens and reads a regular file without following symlinks, bounded to `maxBytes`. */
async function readRegularFileBounded(
	fullPath: string,
	maxBytes: number
): Promise<
	| { ok: true; bytes: Uint8Array }
	| { ok: false; reason: 'symlink' | 'too-large' | 'not-regular' | 'missing' }
> {
	let info: Awaited<ReturnType<typeof lstat>>;
	try {
		info = await lstat(fullPath);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException | undefined)?.code;
		if (code === 'ENOENT' || code === 'ENOTDIR') return { ok: false, reason: 'missing' };
		return { ok: false, reason: 'not-regular' };
	}
	if (info.isSymbolicLink()) return { ok: false, reason: 'symlink' };
	if (!info.isFile()) return { ok: false, reason: 'not-regular' };
	if (info.size > maxBytes) return { ok: false, reason: 'too-large' };

	const flags =
		fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);
	let handle: Awaited<ReturnType<typeof open>> | undefined;
	try {
		handle = await open(fullPath, flags);
		const stat = await handle.stat();
		if (!stat.isFile()) return { ok: false, reason: 'not-regular' };
		if (stat.size > maxBytes) return { ok: false, reason: 'too-large' };
		const cap = maxBytes + 1;
		const buf = Buffer.allocUnsafe(cap);
		let offset = 0;
		while (offset < cap) {
			const { bytesRead } = await handle.read(buf, offset, cap - offset, offset);
			if (bytesRead === 0) break;
			offset += bytesRead;
		}
		if (offset > maxBytes) return { ok: false, reason: 'too-large' };
		const out = new Uint8Array(offset);
		out.set(buf.subarray(0, offset));
		return { ok: true, bytes: out };
	} catch (error) {
		const code = (error as NodeJS.ErrnoException | undefined)?.code;
		if (code === 'ELOOP') return { ok: false, reason: 'symlink' };
		if (code === 'ENOENT') return { ok: false, reason: 'missing' };
		return { ok: false, reason: 'not-regular' };
	} finally {
		await handle?.close().catch(() => {});
	}
}

/**
 * Validates one declared skill directory on disk under `packageRoot` without following any symlink.
 * Enforces T3/T4: reserved name, `lstat` symlink refusal on every path component and descendant,
 * strict UTF-8, 64 KiB/file, 16 files/skill, and AFD `SkillCatalog` frontmatter & URI rules.
 */
export async function scanSkillDirectory(
	packageRoot: string,
	skill: { name: string; path: string },
	key: string
): Promise<{ ok: true; skill: ValidatedSkill } | { ok: false; finding: SkillFinding }> {
	if (isReservedSkillName(skill.name)) {
		return {
			ok: false,
			finding: {
				code: 'SKILL_NAME_RESERVED',
				key,
				message: `The skill name \`${skill.name}\` is reserved for Loam's shell skills.`,
				suggestion: 'Choose a skill name other than `use-loam` and not starting with `loam-`.',
			},
		};
	}
	const normalized = normalizeSkillRelPath(skill.path);
	if (normalized === undefined) {
		return {
			ok: false,
			finding: {
				code: 'MANIFEST_PATH_ESCAPE',
				key,
				message: `The skill path \`${skill.path}\` does not stay inside the package root.`,
				suggestion: 'Use a relative `/`-separated directory path inside the package root.',
			},
		};
	}

	// Verify every path component from `packageRoot` downward with `lstat` so no parent or leaf is a symlink.
	let current = packageRoot;
	for (const segment of normalized.split('/')) {
		current = join(current, segment);
		let info: Awaited<ReturnType<typeof lstat>>;
		try {
			info = await lstat(current);
		} catch {
			return {
				ok: false,
				finding: {
					code: 'MANIFEST_FILE_MISSING',
					key,
					message: `\`${skill.path}\` does not exist inside the package.`,
					suggestion: 'Add the skill directory holding `SKILL.md` inside the package.',
				},
			};
		}
		if (info.isSymbolicLink()) {
			return {
				ok: false,
				finding: {
					code: 'SKILL_SYMLINK_REFUSED',
					key,
					message: `\`${skill.path}\` traverses a symbolic link, which is refused for skill directories.`,
					suggestion: 'Replace symbolic links in the skill directory with regular files.',
				},
			};
		}
		if (!info.isDirectory()) {
			return {
				ok: false,
				finding: {
					code: 'MANIFEST_FILE_MISSING',
					key,
					message: `\`${skill.path}\` is not a directory holding \`SKILL.md\`.`,
					suggestion: 'Point `skills[].path` at a regular directory holding `SKILL.md`.',
				},
			};
		}
	}

	const collected: ValidatedSkillFile[] = [];
	const walk = async (dir: string, relPrefix: string): Promise<SkillFinding | undefined> => {
		const entries = await readdir(dir, { withFileTypes: true });
		entries.sort((a, b) => compareUtf8(a.name, b.name));
		for (const entry of entries) {
			if (entry.name === OUTPUT_MARKER) continue;
			const full = join(dir, entry.name);
			const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
			let info: Awaited<ReturnType<typeof lstat>>;
			try {
				info = await lstat(full);
			} catch {
				return {
					code: 'MANIFEST_FILE_MISSING',
					key,
					message: `Skill entry \`${normalized}/${rel}\` could not be inspected.`,
					suggestion: 'Ensure every entry in the skill directory is a readable regular file.',
				};
			}
			if (info.isSymbolicLink()) {
				return {
					code: 'SKILL_SYMLINK_REFUSED',
					key,
					message: `Skill directory \`${normalized}\` contains a symbolic link at \`${rel}\`.`,
					suggestion: 'Replace symbolic links in skill directories with regular files.',
				};
			}
			if (info.isDirectory()) {
				const nested = await walk(full, rel);
				if (nested) return nested;
				continue;
			}
			if (!info.isFile()) {
				return {
					code: 'SKILL_SYMLINK_REFUSED',
					key,
					message: `Skill directory \`${normalized}\` contains a non-regular entry at \`${rel}\`.`,
					suggestion: 'Keep only regular UTF-8 files and subdirectories inside skill directories.',
				};
			}
			if (collected.length >= SKILL_MAX_FILES) {
				return {
					code: 'SKILL_LIMIT_EXCEEDED',
					key,
					message: `Skill \`${skill.name}\` exceeds the maximum of ${SKILL_MAX_FILES} files.`,
					suggestion: `Keep at most ${SKILL_MAX_FILES} files in each skill directory.`,
				};
			}
			const read = await readRegularFileBounded(full, SKILL_FILE_MAX_BYTES);
			if (!read.ok) {
				if (read.reason === 'symlink' || read.reason === 'not-regular') {
					return {
						code: 'SKILL_SYMLINK_REFUSED',
						key,
						message: `Skill entry \`${normalized}/${rel}\` is a symbolic link or non-regular file.`,
						suggestion: 'Replace symbolic links in skill directories with regular files.',
					};
				}
				if (read.reason === 'too-large') {
					return {
						code: 'SKILL_LIMIT_EXCEEDED',
						key,
						message: `Skill file \`${normalized}/${rel}\` exceeds the ${SKILL_FILE_MAX_BYTES}-byte (64 KiB) limit.`,
						suggestion: 'Keep every skill file at or under 64 KiB.',
					};
				}
				return {
					code: 'MANIFEST_FILE_MISSING',
					key,
					message: `Skill file \`${normalized}/${rel}\` could not be read.`,
					suggestion: 'Ensure every skill file is a readable regular file.',
				};
			}
			if (!isValidStrictUtf8(read.bytes)) {
				return {
					code: 'SKILL_INVALID_UTF8',
					key,
					message: `Skill file \`${normalized}/${rel}\` is not valid UTF-8.`,
					suggestion: 'Encode every skill file as valid UTF-8 text.',
				};
			}
			collected.push({ path: rel, bytes: read.bytes });
		}
		return undefined;
	};

	const walkProblem = await walk(current, '');
	if (walkProblem) return { ok: false, finding: walkProblem };

	if (!collected.some((file) => file.path === 'SKILL.md')) {
		return {
			ok: false,
			finding: {
				code: 'MANIFEST_FILE_MISSING',
				key,
				message: `\`${skill.path}\` is not a directory holding \`SKILL.md\`.`,
				suggestion: 'Add `SKILL.md` to the skill directory.',
			},
		};
	}

	collected.sort((a, b) => compareUtf8(a.path, b.path));
	const totalBytes = collected.reduce((sum, file) => sum + file.bytes.byteLength, 0);
	if (totalBytes > SKILL_CATALOG_MAX_BYTES) {
		return {
			ok: false,
			finding: {
				code: 'SKILL_LIMIT_EXCEEDED',
				key,
				message: `Skill \`${skill.name}\` totals ${totalBytes} bytes, exceeding the ${SKILL_CATALOG_MAX_BYTES}-byte (256 KiB) catalog limit.`,
				suggestion: 'Trim skill files so the catalog stays at or under 256 KiB.',
			},
		};
	}

	// Validate AFD SkillCatalog S2 rules (YAML frontmatter `name`/`description`, `name === lastSegment(path)`,
	// relative file paths and RFC 3986 §6.2.2 URI containment and uniqueness) without loading Zod.
	const frontmatterError = validateSkillFrontmatterAndUris(skill.name, normalized, collected);
	if (frontmatterError !== undefined) {
		return {
			ok: false,
			finding: {
				code: 'SKILL_FRONTMATTER_INVALID',
				key,
				message: `Skill \`${skill.name}\` failed frontmatter or URI validation: ${frontmatterError}.`,
				suggestion:
					'Give `SKILL.md` YAML frontmatter with `name` matching the skill name and a 1–1,024 character `description`, and keep relative resource paths clean.',
			},
		};
	}

	return {
		ok: true,
		skill: {
			name: skill.name,
			path: normalized,
			files: collected,
			totalBytes,
			digest: skillContentDigest(collected),
		},
	};
}

/**
 * Validates every `[[skills]]` entry declared by `manifest` under `packageRoot`.
 * Enforces max 8 skills per app, per-skill rules via {@link scanSkillDirectory}, and the 256 KiB total cap.
 */
export async function validateAppSkillsOnDisk(
	packageRoot: string,
	manifest: ManifestV5,
	keyPrefix = ''
): Promise<{ skills: ValidatedSkill[]; findings: SkillFinding[] }> {
	const declared = manifest.skills ?? [];
	const findings: SkillFinding[] = [];
	const skills: ValidatedSkill[] = [];
	const scopedKey = (suffix: string) => (keyPrefix ? `${keyPrefix}: ${suffix}` : suffix);
	if (declared.length > SKILL_MAX_PER_APP) {
		findings.push({
			code: 'SKILL_LIMIT_EXCEEDED',
			key: scopedKey('skills'),
			message: `This app declares ${declared.length} skills, exceeding the maximum of ${SKILL_MAX_PER_APP} skills per app.`,
			suggestion: `Declare at most ${SKILL_MAX_PER_APP} \`[[skills]]\` entries per app.`,
		});
		return { skills: [], findings };
	}
	let totalBytes = 0;
	for (const [index, entry] of declared.entries()) {
		const res = await scanSkillDirectory(packageRoot, entry, scopedKey(`skills[${index}].path`));
		if (!res.ok) {
			findings.push(res.finding);
			continue;
		}
		totalBytes += res.skill.totalBytes;
		if (totalBytes > SKILL_CATALOG_MAX_BYTES) {
			findings.push({
				code: 'SKILL_LIMIT_EXCEEDED',
				key: scopedKey('skills'),
				message: `This app's skills total ${totalBytes} bytes, exceeding the ${SKILL_CATALOG_MAX_BYTES}-byte (256 KiB) catalog limit.`,
				suggestion: 'Reduce skill file sizes so the emitted catalog stays at or under 256 KiB.',
			});
			return { skills: [], findings };
		}
		skills.push(res.skill);
	}
	return { skills, findings };
}

/**
 * Builds the host-generated `skills-index.json` document (version 1, UTF-8-sorted skill entries and
 * relative file paths) for a desktop app package.
 */
export function buildSkillsIndexJson(skills: readonly ValidatedSkill[]): string {
	const entries: SkillsIndexEntry[] = [...skills]
		.sort((a, b) => compareUtf8(a.name, b.name) || compareUtf8(a.path, b.path))
		.map((skill) => ({
			name: skill.name,
			path: skill.path,
			files: skill.files.map((file) => file.path),
		}));
	const doc: SkillsIndexV1 = {
		version: SKILLS_INDEX_VERSION,
		skills: entries,
	};
	return `${JSON.stringify(doc, null, '\t')}\n`;
}
