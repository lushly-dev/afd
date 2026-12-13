#!/usr/bin/env node
/**
 * Botcore skill versions: a changed skill must move its version (#4904).
 *
 * `botcore skill-status` calls a seeded copy current when its `metadata.version` matches the
 * source's, so a skill whose content changed without a version bump leaves every stale copy
 * reported `ok`. This check compares each skill folder under SKILLS_DIR with the newest
 * `botcore-v*` tag and fails when the folder differs while the version in its SKILL.md does not
 * move forward. One bump per release is enough: a later change before the next tag compares
 * against the same tag, so it needs none.
 *
 * A skill the tag does not hold is new and needs no bump; one removed since the tag is ignored.
 *
 *   node scripts/check-skill-versions.mjs [--base <tag>] [--ref <commit>]
 *
 * Without --ref it reads the working tree, uncommitted and untracked files included; with --ref it
 * reads that commit, to show the check against history (#4905's parent fails it). Without --base
 * it takes the highest `botcore-v*` tag at or below Botcore's own version (VERSION_FILE): the last
 * published release on a pull request, the release pull request included, and the tag itself on a
 * publish run. A release publishes only from its tag, so a version that was merged but never
 * tagged (0.20.0 and 0.23.0 were not) was never published by publish-botcore.yml: the check compares with the tag before
 * it, the last copy anyone could have seeded. It names the tag it compared with. It fails when there
 * is none rather than passing: a shallow CI checkout has no tags until they are fetched. Botcore's
 * CI runs it on every pull request, and `pnpm version-track botcore` runs it before writing a
 * release.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const SKILLS_DIR = 'endpoints/botcore/src/botcore/skills';
export const TAG_PREFIX = 'botcore-v';
/** Botcore's own version, which picks the tag: the highest at or below it. */
export const VERSION_FILE = 'endpoints/botcore/package.json';
const MANIFESTS = ['SKILL.md', 'skill.md'];

const gitIn = (root) => (args) =>
	execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

/**
 * The version Botcore reads from a SKILL.md's frontmatter (frontmatter.py): a `version` key
 * directly under the block `metadata:` map, else a top-level `version:`, else null. A key nested
 * deeper (`metadata.tool.version`) is not it.
 */
export function skillVersion(text) {
	const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
	if (!match) return null;
	const scalar = (raw) => raw.replace(/\s+#.*$/, '').replace(/^(['"])(.*)\1$/, '$2');
	let inMetadata = false;
	let childIndent = null; // the indentation of metadata's own keys, set by its first key
	let nested = null;
	let topLevel = null;
	for (const line of match[1].split(/\r?\n/)) {
		if (!line.trim() || /^\s*#/.test(line)) continue;
		const field = /^(\s*)([^\s:#][^:]*):(?:\s+(.*?))?\s*$/.exec(line);
		if (!field) continue;
		const indent = field[1].length;
		if (indent === 0) {
			inMetadata = field[2] === 'metadata' && !field[3];
			childIndent = null;
			if (field[2] === 'version' && field[3]) topLevel = scalar(field[3]);
			continue;
		}
		if (!inMetadata) continue;
		childIndent ??= indent;
		if (indent === childIndent && field[2] === 'version' && field[3]) nested = scalar(field[3]);
	}
	return nested ?? topLevel;
}

/** Compare dotted numeric versions: negative, zero or positive; null when either is not one. */
export function compareVersions(a, b) {
	const parse = (v) => (/^\d+(\.\d+)*$/.test(v ?? '') ? v.split('.').map(Number) : null);
	const [x, y] = [parse(a), parse(b)];
	if (!x || !y) return null;
	for (let i = 0; i < Math.max(x.length, y.length); i++) {
		const d = (x[i] ?? 0) - (y[i] ?? 0);
		if (d) return d;
	}
	return 0;
}

/**
 * The highest `botcore-v*` tag by version, or null; with `atMost`, the highest at or below that
 * version. Botcore's own version is `atMost`, so a pull request and the release one compare with
 * the last tagged (published) release, and a publish run on a tag compares with that tag, even
 * after a newer one.
 */
export function lastTag(git, prefix = TAG_PREFIX, atMost = null) {
	const tags = paths(git(['tag', '--list', `${prefix}*`]).replaceAll('\n', '\0'))
		.map((tag) => tag.trim())
		.filter((tag) => compareVersions(tag.slice(prefix.length), '0') !== null)
		.filter((tag) => atMost === null || compareVersions(tag.slice(prefix.length), atMost) <= 0);
	tags.sort((a, b) => compareVersions(b.slice(prefix.length), a.slice(prefix.length)));
	return tags[0] ?? null;
}

/** NUL-delimited git output (`-z`), so no path is quoted. */
const paths = (text) => text.split('\0').filter(Boolean);

/**
 * The problems with the skills under `directory`, compared with `base` (default: the tag Botcore's
 * own version picks), as `{ skill, version, message, suggestion }`, and the tag compared with.
 * `ref` null reads the working tree.
 */
export function checkSkillVersions(options) {
	return compareSkills(options).problems;
}

/** The tag compared with (null when none could be chosen) and the problems. */
export function compareSkills({
	root,
	directory = SKILLS_DIR,
	prefix = TAG_PREFIX,
	versionFile = VERSION_FILE,
	base,
	ref = null,
	git = gitIn(root),
}) {
	const fail = (message, suggestion) => ({
		tag: null,
		problems: [{ skill: null, version: null, message, suggestion }],
	});
	const show = (rev, path) => git(['show', `${rev}:${path}`]);
	const readAt = (path) =>
		ref
			? show(ref, path)
			: existsSync(join(root, path))
				? readFileSync(join(root, path), 'utf8')
				: null;
	let own = null;
	if (!base) {
		own = JSON.parse(readAt(versionFile) ?? '{}').version ?? null;
		if (compareVersions(own, '0') === null)
			return fail(
				`${versionFile} holds no version to choose the ${prefix}* tag by`,
				'Run from the repository root, or pass --base <tag>'
			);
	}
	const tag = base ?? lastTag(git, prefix, own);
	if (!tag)
		return fail(
			`No ${prefix}* tag at or below ${own} to compare ${directory} with`,
			`Fetch the tags (git fetch origin 'refs/tags/${prefix}*:refs/tags/${prefix}*'), or pass --base <tag>`
		);

	// Each skill's manifest path; Botcore also reads a lowercase skill.md (frontmatter.py).
	const skillsIn = (files) => {
		const found = new Map();
		for (const path of files) {
			const parts = path.slice(directory.length + 1).split('/');
			if (parts.length !== 2 || !MANIFESTS.includes(parts[1])) continue;
			if (!found.has(parts[0]) || parts[1] === MANIFESTS[0]) found.set(parts[0], path);
		}
		return found;
	};
	const tree = (rev) => paths(git(['ls-tree', '-r', '-z', '--name-only', rev, '--', directory]));
	const present = ref
		? tree(ref)
		: paths(
				git(['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', directory])
			).filter((path) => existsSync(join(root, path)));
	// Every skill at the ref, so a scan that finds none fails instead of passing.
	const skills = skillsIn(present);
	// The skills the tag holds, from its tree: a skill it lacks is new and needs no bump.
	const released = skillsIn(tree(tag));
	if (!skills.size)
		return fail(
			`No skill (a folder with SKILL.md) found under ${directory}${ref ? ` at ${ref}` : ''}`,
			'Run from the repository root, or pass a --ref that holds the skills'
		);

	const changed = new Set([
		// --no-renames: a file moved between skills changes both, not only the destination.
		...paths(
			git([
				'diff',
				'--name-only',
				'-z',
				'--no-renames',
				tag,
				...(ref ? [ref] : []),
				'--',
				directory,
			])
		),
		...(ref
			? []
			: paths(git(['ls-files', '-z', '--others', '--exclude-standard', '--', directory]))),
	]);
	const changedSkills = new Set(
		[...changed]
			.map((path) => path.slice(directory.length + 1).split('/'))
			.filter((parts) => parts.length > 1)
			.map(([name]) => name)
	);

	const problems = [];
	for (const skill of [...changedSkills].sort()) {
		if (!skills.has(skill) || !released.has(skill)) continue; // removed, or new since the tag
		const was = skillVersion(show(tag, released.get(skill)));
		const file = skills.get(skill);
		const now = skillVersion(readAt(file) ?? '');
		const order = compareVersions(now, was);
		if (order === null)
			problems.push({
				skill,
				version: now,
				message: `${skill} has changed since ${tag}, and its metadata.version (${now ?? 'none'}, was ${was ?? 'none'}) is not a dotted version`,
				suggestion: `Set metadata.version in ${file} to a version above ${was ?? 'the released one'}`,
			});
		else if (order <= 0)
			problems.push({
				skill,
				version: now,
				message: `${skill} has changed since ${tag}, but its metadata.version is still ${now}${order < 0 ? ` (below ${was})` : ''}`,
				suggestion: `Bump metadata.version in ${file} above ${was} so botcore skill-status reports stale copies (skill-manager's Versions rule)`,
			});
	}
	return { tag, problems };
}

export function main(args = process.argv.slice(2), root = process.cwd()) {
	const options = { root };
	for (let i = 0; i < args.length; i++) {
		if (args[i] === '--base' && args[i + 1]) options.base = args[++i];
		else if (args[i] === '--ref' && args[i + 1]) options.ref = args[++i];
		else throw new Error(`Unknown or incomplete argument: ${args[i]}`);
	}
	const { tag, problems } = compareSkills(options);
	for (const { message, suggestion } of problems) {
		console.error(`  ✘ ${message}`);
		console.error(`    💡 ${suggestion}\n`);
	}
	if (problems.length) {
		console.error(`  ✘ ${problems.length} Botcore skill version problem(s)`);
		process.exitCode = 1;
	} else console.log(`  ✓ Every Botcore skill changed since ${tag} moved its version`);
	return problems;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	try {
		main(process.argv.slice(2), resolve(dirname(fileURLToPath(import.meta.url)), '..'));
	} catch (error) {
		console.error(error.message);
		process.exitCode = 1;
	}
}
