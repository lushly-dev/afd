#!/usr/bin/env node
/** Deterministic project installations; edit canonical sources, never projections. */
import { lstat, mkdir, readdir, readFile, readlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const idPattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const textExtensions = new Set(['.md', '.txt', '.yaml', '.yml', '.json', '.toml']);

function relativePath(value) {
	if (
		typeof value !== 'string' ||
		!value ||
		value.includes('\\') ||
		value.split('/').some((part) => !part || part === '.' || part === '..') ||
		path.isAbsolute(value)
	) {
		throw new Error(`Expected a repository-relative path: ${value}`);
	}
	return value;
}

async function inside(root, relative) {
	const parts = relativePath(relative).split('/');
	let current = root;
	for (const part of parts) {
		current = path.join(current, part);
		try {
			if ((await lstat(current)).isSymbolicLink())
				throw new Error(`Symlink is not an authoring path: ${relative}`);
		} catch (error) {
			if (error.code !== 'ENOENT') throw error;
		}
	}
	return current;
}

async function files(directory) {
	let entries;
	try {
		entries = await readdir(directory, { withFileTypes: true });
	} catch (error) {
		if (error.code === 'ENOENT') return [];
		throw error;
	}
	const result = [];
	for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
		if (entry.isSymbolicLink())
			throw new Error(`Symlink in skill tree: ${directory}/${entry.name}`);
		if (entry.isDirectory()) {
			for (const child of await files(path.join(directory, entry.name)))
				result.push(`${entry.name}/${child}`);
		} else if (entry.isFile()) result.push(entry.name);
		else throw new Error(`Unsupported skill resource: ${directory}/${entry.name}`);
	}
	return result;
}

function escapeRegex(value) {
	return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Hosts list every model-invocable skill's description in a shared budget (Claude Code
// about 1% of the context window, Codex about 2%) and drop entries once it overflows.
const listedFields = ['description', 'when_to_use'];
const maxDescription = 1024;
// Hosts list about 8,000 characters when they can't size the listing from the context window.
const hostListingFallback = 8000;

function blockScalar(indicator, lines, field, terminated) {
	const header = indicator.match(/^([>|])([-+]?)$/);
	if (!header || header[2] === '+')
		throw new Error(`Unsupported ${field} block scalar: ${indicator}`);
	// Clipping keeps the final line break only when the content has one.
	const broken = terminated || (lines.length > 0 && !lines.at(-1).trim());
	while (lines.length && !lines.at(-1).trim()) lines.pop();
	const indent = Math.min(
		...lines.filter((line) => line.trim()).map((line) => line.match(/^ */)[0].length)
	);
	if (!lines.length) return '';
	const body = lines.map((line) => line.slice(indent));
	if (header[1] === '>' && body.some((line) => /^\s/.test(line)))
		throw new Error(`Unsupported indented ${field} folding`);
	const text =
		header[1] === '|'
			? body.join('\n')
			: body.reduce(
					(result, line, index) =>
						index === 0
							? line
							: result + (line === '' ? '\n' : body[index - 1] === '' ? '' : ' ') + line,
					''
				);
	return header[2] === '-' || !broken ? text : `${text}\n`;
}

function scalar(value, lines, field, terminated) {
	if (/^[>|]/.test(value))
		return blockScalar(value.replace(/\s+#.*$/, ''), lines, field, terminated);
	if (/^[[{&*!%@`]/.test(value) || /^(?:~|null|Null|NULL)$/.test(value))
		throw new Error(`Unsupported ${field} value: ${value}`);
	if (value.startsWith('"') || value.startsWith("'")) {
		const quote = value[0];
		if (lines.length || value.length < 2 || !value.endsWith(quote))
			throw new Error(`Unsupported multi-line quoted ${field}`);
		return quote === '"' ? JSON.parse(value) : value.slice(1, -1).replaceAll("''", "'");
	}
	if (lines.some((line) => /^\s*(?:- |#|[\w-]+:\s)/.test(line)))
		throw new Error(`Unsupported multi-line plain ${field}`);
	const text = [value.replace(/(?:^|\s+)#.*$/, ''), ...lines.map((line) => line.trim())]
		.filter((part, index) => index === 0 || part)
		.join(' ')
		.trim();
	// An empty value is YAML null: the host treats the field as omitted.
	return text || undefined;
}

function flag(value, lines, field) {
	if (lines.length) throw new Error(`Unsupported multi-line ${field}`);
	// Only an unquoted YAML boolean disables listing; anything else stays listed.
	return /^(?:true|True|TRUE)$/.test(value.replace(/\s+#.*$/, ''));
}

const listedKeys = [...listedFields, 'disable-model-invocation'];

/** The listed frontmatter scalars; any syntax outside this narrow subset fails closed. */
export function listingFields(text) {
	const match = text.replace(/^\uFEFF/, '').match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
	if (!match) return {};
	const lines = match[1].split(/\r?\n/);
	const fields = {};
	let previous;
	for (let index = 0; index < lines.length; index++) {
		const line = lines[index];
		if (/^-(?:\s|$)/.test(line)) {
			// A block sequence belongs to the key above it; a listed field is never a list.
			if (listedKeys.includes(previous)) throw new Error(`Unsupported ${previous} list`);
			continue;
		}
		if (!line.trim() || /^(?:\s|#)/.test(line)) continue;
		const key = line.match(/^([A-Za-z_][\w-]*):(?:[ \t]+(.*))?$/);
		if (!key) throw new Error(`Unsupported frontmatter line: ${line}`);
		const continuation = [];
		while (index + 1 < lines.length && /^(?:\s|$)/.test(lines[index + 1]))
			continuation.push(lines[++index]);
		const [, field, raw = ''] = key;
		previous = field;
		if (!listedKeys.includes(field)) continue;
		if (Object.hasOwn(fields, field)) throw new Error(`Duplicate frontmatter key: ${field}`);
		const value = raw.trim();
		fields[field] =
			field === 'disable-model-invocation'
				? flag(value, continuation, field)
				: scalar(value, continuation, field, index + 1 < lines.length);
	}
	return fields;
}

// A skill without a description is listed by its first body paragraph.
function firstParagraph(text) {
	const source = text.replace(/^\uFEFF/, '');
	const body = source.replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, '');
	const paragraph = [];
	for (const line of body.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (!trimmed) {
			if (paragraph.length) break;
			continue;
		}
		if (!paragraph.length && (trimmed.startsWith('#') || /^<!--.*-->$/.test(trimmed))) continue;
		paragraph.push(trimmed);
	}
	return paragraph.join(' ');
}

/**
 * botcore skill lint budgets the same listing from botcore.toml [skills] listing_budget.
 * When that section exists, its budget must equal the matching profile's listingBudget.
 */
async function checkBotcoreBudget(root, manifest) {
	let text;
	try {
		text = await readFile(await inside(root, 'botcore.toml'), 'utf8');
	} catch (error) {
		if (error.code === 'ENOENT') return;
		throw error;
	}
	const section = text.match(/^\[skills\][ \t]*\r?\n([\s\S]*?)(?=^\[|(?![\s\S]))/m)?.[1];
	if (section === undefined) return;
	const field = (key) =>
		section.match(new RegExp(`^${key}[ \\t]*=[ \\t]*(.*?)[ \\t]*(?:#.*)?$`, 'm'))?.[1];
	const rawBudget = field('listing_budget');
	const rawSource = field('source_dir');
	const sourceDir =
		rawSource === undefined ? '.claude/skills' : rawSource.match(/^"([^"]+)"$/)?.[1];
	if (!sourceDir) throw new Error('Unsupported botcore.toml [skills] source_dir value');
	const profile = Object.entries(manifest.profiles).find(([, value]) => value.root === sourceDir);
	if (!profile) return;
	const budget = rawBudget === undefined ? undefined : Number(rawBudget);
	if (budget !== profile[1].listingBudget)
		throw new Error(
			`botcore.toml [skills] listing_budget (${rawBudget ?? 'unset, so 8000'}) must equal listingBudget ${profile[1].listingBudget} for ${profile[0]}`
		);
}

/** Botcore records ownership as metadata.source; older files use a top-level source. */
export function declaresOwner(text, owner) {
	const frontmatter = text.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)?.[1] ?? '';
	const value = escapeRegex(owner);
	return (
		new RegExp(`^source: ${value}$`, 'm').test(frontmatter) ||
		new RegExp(`^metadata:\\r?\\n(?:[ \\t]+.*\\r?\\n)*?[ \\t]+source: ${value}$`, 'm').test(
			frontmatter
		)
	);
}

/** Characters a skill adds to the host listing; user-only skills are not listed. */
/**
 * The owner's standing rule of 2026-11-12, after Lushly's budget rules: a pull request that
 * still needs more listing raises the budget itself, up to the hosts' fallback listing size.
 */
export function listingRaiseAdvice(characters) {
	const raise = Math.ceil(characters / 100) * 100;
	return raise <= hostListingFallback
		? `If it still doesn't fit, raise listingBudget and botcore.toml's listing_budget to ${raise} (the total rounded up to a multiple of 100) in the same pull request, under the owner's standing rule.`
		: `Raising listingBudget to ${raise} would go past the hosts' ${hostListingFallback}-character fallback listing, so ask the owner first.`;
}

export function listingCharacters(text, skill) {
	let fields;
	try {
		fields = listingFields(text);
	} catch (error) {
		throw new Error(`${error.message} (${skill})`);
	}
	if ((fields.description?.length ?? 0) > maxDescription)
		throw new Error(`Description over ${maxDescription} characters: ${skill}`);
	if (fields['disable-model-invocation']) return 0;
	// An empty description is listed like an omitted one.
	const description = fields.description || firstParagraph(text);
	return description.length + (fields.when_to_use?.length ?? 0);
}

export function projectText(text, { name, canonical, rewrites = {} }, aliases, file) {
	// Paths and long skill identifiers are unambiguous. Ordinary words such as
	// commit/release/review are rewritten only by explicit per-file literals.
	for (const [source, alias] of aliases) {
		text = text.replace(
			new RegExp(`((?:skills/|\\.\\./))${escapeRegex(source)}(?=/)`, 'g'),
			`$1${alias}`
		);
		if (source.includes('-')) {
			text = text.replace(new RegExp(`\\x60${escapeRegex(source)}\\x60`, 'g'), `\`${alias}\``);
			text = text.replace(new RegExp(`(?<![\\w-])${escapeRegex(source)}(?= skill\\b)`, 'g'), alias);
		}
	}
	if (file === 'SKILL.md') {
		const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n/);
		if (!match || !new RegExp(`^name: ${escapeRegex(canonical)}$`, 'm').test(match[1]))
			throw new Error(`Canonical frontmatter name mismatch: ${canonical}`);
		const frontmatter = match[0].replace(/^name: .+$/m, `name: ${name}`);
		text =
			frontmatter +
			`\n<!-- Generated from skills/exports.json; edit the canonical ${canonical} skill. -->\n` +
			text.slice(match[0].length);
		// Only this skill's own slash invocation, never unrelated command examples.
		text = text.replace(
			new RegExp(`\\x60/${escapeRegex(canonical)}(?=\\x60| )`, 'g'),
			`\`/${name}`
		);
	}
	for (const [from, to] of rewrites[file] ?? []) {
		if (!from || typeof to !== 'string' || !text.includes(from))
			throw new Error(`Stale explicit rewrite: ${name}/${file}: ${from}`);
		text = text.split(from).join(to);
	}
	return text;
}

/**
 * Preflight all trees before writing; unknown consumer resources are never deleted.
 * Each profile's listing must fit its declared listingBudget (description characters).
 */
export async function syncProfiles(root, { write = false, onListing } = {}) {
	root = path.resolve(root);
	if ((await lstat(root)).isSymbolicLink())
		throw new Error('Repository root must not be a symlink');
	const manifest = JSON.parse(await readFile(await inside(root, 'skills/exports.json'), 'utf8'));
	const rawSources = Array.isArray(manifest.canonical)
		? manifest.canonical
		: manifest.canonical
			? [manifest.canonical]
			: [];
	if (manifest.version !== 1 || rawSources.length === 0)
		throw new Error('Unsupported skill export manifest');
	const sourcesByOwner = new Map();
	const ownersBySkill = new Map();
	for (const source of rawSources) {
		if (
			!source ||
			typeof source.owner !== 'string' ||
			!idPattern.test(source.owner) ||
			source.resources !== 'complete-tree'
		)
			throw new Error('Unsupported skill export manifest');
		if (sourcesByOwner.has(source.owner))
			throw new Error(`Duplicate canonical owner: ${source.owner}`);
		const canonicalRoot = await inside(root, source.root);
		const catalog = source.skills;
		if (
			!Array.isArray(catalog) ||
			catalog.some((id) => !idPattern.test(id)) ||
			new Set(catalog).size !== catalog.length
		)
			throw new Error(`Invalid canonical skill catalog: ${source.owner}`);
		const actual = (await readdir(canonicalRoot, { withFileTypes: true }))
			.filter((entry) => entry.isDirectory())
			.map((entry) => entry.name)
			.sort();
		if (JSON.stringify(actual) !== JSON.stringify([...catalog].sort()))
			throw new Error(`Canonical catalog drift (${source.owner}): update skills/exports.json`);
		sourcesByOwner.set(source.owner, { ...source, absRoot: canonicalRoot });
		for (const id of catalog) {
			const owners = ownersBySkill.get(id) ?? [];
			owners.push(source.owner);
			ownersBySkill.set(id, owners);
		}
	}
	if (!sourcesByOwner.has('botcore'))
		throw new Error('Unsupported skill export manifest: botcore canonical owner is required');
	const changes = [];
	// Scripts canonical in `scripts/` that are mirrored into packaged skill data (and then projected).
	const staged = new Map();
	if (manifest.canonicalScripts !== undefined) {
		if (!Array.isArray(manifest.canonicalScripts))
			throw new Error('canonicalScripts must be an array');
		for (const item of manifest.canonicalScripts) {
			if (!item?.source || !Array.isArray(item.targets) || item.targets.length === 0)
				throw new Error('Each canonicalScripts entry requires source and non-empty targets');
			const sourcePath = await inside(root, item.source);
			const expected = await readFile(sourcePath);
			for (const targetRel of item.targets) {
				const targetPath = await inside(root, targetRel);
				let current;
				try {
					current = await readFile(targetPath);
				} catch (error) {
					if (error.code !== 'ENOENT') throw error;
				}
				staged.set(targetPath, expected);
				if (!current?.equals(expected)) changes.push({ path: targetPath, content: expected });
			}
		}
	}
	for (const [profileName, profile] of Object.entries(manifest.profiles)) {
		const destinationRoot = await inside(root, profile.root);
		const entries = [
			...profile.projections,
			...profile.overrides,
			...profile.local.map((name) => ({ name })),
		];
		if (
			entries.some((entry) => !idPattern.test(entry.name)) ||
			new Set(entries.map((entry) => entry.name)).size !== entries.length
		)
			throw new Error(`Invalid or duplicate profile entry: ${profileName}`);
		const resolveCanonical = (entry, isOverride) => {
			const explicitOwner = isOverride ? entry.canonicalOwner : entry.owner;
			if (explicitOwner !== undefined) {
				const source = sourcesByOwner.get(explicitOwner);
				if (!source || !source.skills.includes(entry.canonical))
					throw new Error(`Unknown canonical source: ${profileName}`);
				return source;
			}
			const owners = ownersBySkill.get(entry.canonical);
			if (!owners || owners.length === 0)
				throw new Error(`Unknown canonical source: ${profileName}`);
			if (owners.length > 1)
				throw new Error(
					`Ambiguous canonical source (${entry.canonical}): specify owner in ${profileName}`
				);
			return sourcesByOwner.get(owners[0]);
		};
		const canonicalRefs = [
			...profile.projections.map((entry) => ({ entry, isOverride: false })),
			...profile.overrides
				.filter((entry) => entry.canonical)
				.map((entry) => ({ entry, isOverride: true })),
		];
		const resolvedCanonical = new Map();
		for (const { entry, isOverride } of canonicalRefs) {
			resolvedCanonical.set(entry, resolveCanonical(entry, isOverride));
		}
		const aliasKeys = canonicalRefs.map(
			({ entry }) => `${resolvedCanonical.get(entry).owner}:${entry.canonical}`
		);
		if (new Set(aliasKeys).size !== aliasKeys.length)
			throw new Error(`Duplicate canonical alias: ${profileName}`);
		const aliasesByOwner = new Map();
		for (const { entry } of canonicalRefs) {
			if (entry.canonical === entry.name) continue;
			const owner = resolvedCanonical.get(entry).owner;
			const list = aliasesByOwner.get(owner) ?? [];
			list.push([entry.canonical, entry.name]);
			aliasesByOwner.set(owner, list);
		}
		if (!Number.isSafeInteger(profile.listingBudget) || profile.listingBudget <= 0)
			throw new Error(`Profile listingBudget must be a positive integer: ${profileName}`);
		const listing = new Map();
		// The .agents/skills mirror (Codex and other agents) is verified, never traversed or rewritten.
		if (profile.mirror) {
			const mirror = path.join(root, relativePath(profile.mirror));
			await inside(root, path.posix.dirname(profile.mirror));
			// Git checks a link out as a file holding its target when core.symlinks is false, as
			// Git for Windows sets it by default.
			if ((await lstat(mirror)).isFile())
				throw new Error(
					`Invalid skill mirror: ${profile.mirror} is a file, not a symbolic link, because Git checked it out with core.symlinks=false. Recreate the link (Git Bash: rm ${profile.mirror} && (cd ${path.posix.dirname(profile.mirror)} && MSYS=winsymlinks:nativestrict ln -s ${await readFile(mirror, 'utf8')} ${path.posix.basename(profile.mirror)})), or set git config core.symlinks true with Windows Developer Mode on and check it out again`
				);
			if (
				!(await lstat(mirror)).isSymbolicLink() ||
				path.resolve(path.dirname(mirror), await readlink(mirror)) !== destinationRoot
			)
				throw new Error(`Invalid skill mirror: ${profile.mirror}`);
		}
		const installed = await readdir(destinationRoot, { withFileTypes: true });
		for (const entry of installed) {
			if (entry.isSymbolicLink()) throw new Error(`Symlink in profile: ${entry.name}`);
			if (!entries.some(({ name }) => name === entry.name))
				throw new Error(
					`Unclassified local skill: ${entry.name}; add an explicit local/override entry`
				);
		}
		for (const override of profile.overrides) {
			if (override.owner !== 'afd')
				throw new Error(`Override ownership required: ${override.name}`);
			const source = await inside(root, `${profile.root}/${override.name}/SKILL.md`);
			const text = await readFile(source, 'utf8');
			if (!declaresOwner(text, 'afd'))
				throw new Error(`Local override must declare metadata.source: afd: ${override.name}`);
			listing.set(override.name, listingCharacters(text, override.name));
		}
		for (const name of profile.local) {
			let text = '';
			try {
				text = await readFile(await inside(root, `${profile.root}/${name}/SKILL.md`), 'utf8');
			} catch (error) {
				if (error.code !== 'ENOENT') throw error;
			}
			listing.set(name, listingCharacters(text, name));
		}
		for (const entry of profile.projections) {
			const canonicalSource = resolvedCanonical.get(entry);
			const source = await inside(root, `${canonicalSource.root}/${entry.canonical}`);
			const destination = await inside(root, `${profile.root}/${entry.name}`);
			const sourcePrefix = `${source}${path.sep}`;
			const stagedSourceFiles = [...staged.keys()]
				.filter((stagedPath) => stagedPath.startsWith(sourcePrefix))
				.map((stagedPath) => path.relative(source, stagedPath).split(path.sep).join('/'));
			const sourceFiles = [...new Set([...(await files(source)), ...stagedSourceFiles])].sort();
			if (!sourceFiles.includes('SKILL.md'))
				throw new Error(`Missing canonical SKILL.md: ${entry.canonical}`);
			for (const file of await files(destination)) {
				if (!sourceFiles.includes(file))
					throw new Error(
						`Unknown local resource: ${entry.name}/${file}; classify as an override before regeneration`
					);
			}
			const ownerAliases = aliasesByOwner.get(canonicalSource.owner) ?? [];
			for (const file of sourceFiles) {
				const sourceFile = path.join(source, file);
				const original = staged.get(sourceFile) ?? (await readFile(sourceFile));
				const expected = textExtensions.has(path.extname(file))
					? Buffer.from(projectText(original.toString('utf8'), entry, ownerAliases, file))
					: original;
				if (file === 'SKILL.md')
					listing.set(entry.name, listingCharacters(expected.toString('utf8'), entry.name));
				const target = path.join(destination, file);
				let current;
				try {
					current = await readFile(target);
				} catch (error) {
					if (error.code !== 'ENOENT') throw error;
				}
				if (!current?.equals(expected)) changes.push({ path: target, content: expected });
			}
		}
		const characters = [...listing.values()].reduce((total, size) => total + size, 0);
		if (characters > profile.listingBudget) {
			const largest = [...listing]
				.filter(([, size]) => size > 0)
				.sort(([, a], [, b]) => b - a)
				.slice(0, 3)
				.map(([name, size]) => `${name} (${size})`);
			throw new Error(
				`Skill listing over budget for ${profileName}: ${characters} description characters exceed listingBudget ${profile.listingBudget}. Shorten descriptions that aren't earning their length (largest: ${largest.join(', ')}) or remove skills that add no unique context. ${listingRaiseAdvice(characters)}`
			);
		}
		onListing?.(profileName, { characters, budget: profile.listingBudget, skills: listing.size });
	}
	await checkBotcoreBudget(root, manifest);
	if (write)
		for (const change of changes) {
			await mkdir(path.dirname(change.path), { recursive: true });
			await writeFile(change.path, change.content);
		}
	return changes.map((change) => path.relative(root, change.path).split(path.sep).join('/'));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	try {
		const args = process.argv.slice(2);
		if (
			args.some((arg) => !['--write', '--check', '--json'].includes(arg)) ||
			new Set(args).size !== args.length ||
			(args.includes('--write') && args.includes('--check'))
		)
			throw new Error('Usage: node scripts/skill-profiles.mjs [--check|--write] [--json]');
		const write = args.includes('--write');
		const listings = [];
		const changes = await syncProfiles(fileURLToPath(new URL('..', import.meta.url)), {
			write,
			onListing: (profile, { characters, budget, skills }) =>
				listings.push(
					`Skill listing (${profile}): ${characters} of ${budget} description characters across ${skills} skills.`
				),
		});
		if (args.includes('--json')) {
			console.log(
				JSON.stringify({
					success: write || changes.length === 0,
					changed: changes,
					mode: write ? 'write' : 'check',
				})
			);
		} else if (changes.length) {
			console.log(
				`${write ? 'Generated' : 'Stale'} skill resources (${changes.length}):\n${changes.join('\n')}`
			);
		} else console.log('Skill profiles match canonical sources.');
		if (!args.includes('--json')) for (const line of listings) console.log(line);
		if (changes.length && !write) process.exitCode = 1;
	} catch (error) {
		console.error(error.message);
		process.exitCode = 1;
	}
}
