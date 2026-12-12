/**
 * @fileoverview The Skills over MCP extension's catalog (`io.modelcontextprotocol/skills`,
 * SEP-2640; `spec/mcp-resources.md`, S1 to S8).
 *
 * A {@link SkillCatalog} is fixed when it is built: the constructor reads each skill's bytes
 * once, checks every rule of S2 and computes the digests, so a catalog that exists is one the
 * server can serve. The server serves skills as data: it reads only the frontmatter, never
 * follows instructions in a skill and never widens anything for one.
 *
 * @example
 * ```typescript
 * const skills = new SkillCatalog([
 *   {
 *     path: 'hello-greeting',
 *     files: {
 *       'SKILL.md': '---\nname: hello-greeting\ndescription: Greet a person by name.\n---\n\nCall hello-greet.\n',
 *       'references/STYLE.md': '# Style\n',
 *     },
 *   },
 * ]);
 * createMcpServer({ name: 'hello', version: '1.0.0', commands, skills });
 * ```
 */

import { createHash } from 'node:crypto';
import { lstat, readdir, readFile, realpath, stat } from 'node:fs/promises';
import { sep } from 'node:path';
import {
	type CatalogIndex,
	DIGEST_META_KEY,
	finalizeSkill,
	indexCatalog,
	listDirectoryChildren,
	MAX_SKILL_BYTES,
	MAX_SKILL_FILES,
	prepareCatalog,
	SKILLS_EXTENSION_ID,
	type Skill,
	type SkillCatalogOptions,
	skillMimeType,
} from './skills-core.js';

export {
	DIGEST_META_KEY,
	MAX_SKILL_BYTES,
	MAX_SKILL_FILES,
	SKILLS_EXTENSION_ID,
	type Skill,
	type SkillCatalogOptions,
	skillMimeType,
};

/** `sha256:` and the 64 lowercase hexadecimal characters of the SHA-256 of `bytes` (R6). */
export function sha256Digest(bytes: Uint8Array): string {
	return `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
}

/**
 * An ordered, fixed set of Agent Skills a server serves through `skills/list`, `skills/get`,
 * `resources/list` and `resources/read` (and `resources/directory/read` when enabled).
 *
 * @throws An error naming the skill and the rule, when a skill breaks one of S2's checks.
 */
export class SkillCatalog {
	readonly directoryRead: boolean;
	readonly #index: CatalogIndex;

	constructor(skills: readonly Skill[], options: SkillCatalogOptions = {}) {
		this.directoryRead = options.directoryRead === true;
		const prepared = prepareCatalog(skills);
		const built = prepared.map((skill) =>
			finalizeSkill(
				skill,
				skill.orderedFiles.map((file) => sha256Digest(file.bytes))
			)
		);
		this.#index = indexCatalog(built);
	}

	/** The number of skills. */
	get size(): number {
		return this.#index.skills.length;
	}

	/** The `skills/list` entries, in catalog order (S3). */
	entries(): Record<string, unknown>[] {
		return this.#index.skills.map((skill) => skill.entry as unknown as Record<string, unknown>);
	}

	/** One `skills/list` entry by its exact `SKILL.md` URI (S4). */
	entry(uri: string): Record<string, unknown> | undefined {
		return this.#index.entries.get(uri) as unknown as Record<string, unknown> | undefined;
	}

	/** Every skill file as a `resources/list` item, skill by skill and in manifest order (S5). */
	resources(): Record<string, unknown>[] {
		return this.#index.skills.flatMap((skill) =>
			skill.files.map((file) => file.resource as unknown as Record<string, unknown>)
		);
	}

	/** A skill file by its exact URI. */
	file(uri: string): { bytes: Uint8Array; mimeType: string } | undefined {
		return this.#index.files.get(uri);
	}

	/**
	 * The direct children of a skill directory, by exact URI (S6), or `undefined` when `uri` is not
	 * the root or a subdirectory holding a file of a skill.
	 */
	directory(uri: string): Record<string, unknown>[] | undefined {
		const found = this.#index.directories.get(uri);
		if (!found) return undefined;
		return listDirectoryChildren(found, uri) as unknown as Record<string, unknown>[];
	}
}

/**
 * Read a skill from a directory on disk: every regular file under `dir`, addressed by its path
 * relative to `dir`. A symbolic link that leaves the directory, a link to a directory and any
 * other non-regular file is refused (S2).
 *
 * @throws An error naming the skill and the problem.
 */
export async function skillFromDirectory(path: string, dir: string): Promise<Skill> {
	const fail = (problem: string) => new Error(`skill "${path}": ${problem}`);
	const root = await realpath(dir).catch((error: Error) => {
		throw fail(`cannot read ${dir}: ${error.message}`);
	});
	const files: Record<string, Uint8Array> = {};
	let count = 0;
	let total = 0;
	const pending: Array<{ directory: string; prefix: string }> = [{ directory: root, prefix: '' }];
	for (let next = pending.pop(); next; next = pending.pop()) {
		const { directory, prefix } = next;
		for (const name of await readdir(directory)) {
			const relative = `${prefix}${name}`;
			const location = `${directory}${sep}${name}`;
			let source = location;
			let info = await lstat(location);
			if (info.isSymbolicLink()) {
				source = await realpath(location).catch((error: Error) => {
					throw fail(`cannot follow ${relative}: ${error.message}`);
				});
				if (source !== root && !source.startsWith(`${root}${sep}`)) {
					throw fail(`${relative} is a symbolic link that leaves the skill's directory`);
				}
				info = await stat(source);
				if (info.isDirectory()) throw fail(`${relative} is a symbolic link to a directory`);
			}
			if (info.isDirectory()) {
				pending.push({ directory: source, prefix: `${relative}/` });
			} else if (info.isFile()) {
				count += 1;
				if (count > MAX_SKILL_FILES) throw fail(`has more than ${MAX_SKILL_FILES} files`);
				total += info.size;
				if (total > MAX_SKILL_BYTES) throw fail(`has more than ${MAX_SKILL_BYTES} bytes`);
				files[relative] = new Uint8Array(await readFile(source));
			} else {
				throw fail(`${relative} is not a regular file`);
			}
		}
	}
	return { path, files };
}
