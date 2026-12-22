import { existsSync } from 'node:fs';
import { readdir, readFile, realpath } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import type { SpecimenHostError } from './host.js';
import { checkPack } from './pack.js';
import type { PackComponent, PackComponentV1, PackRules, PackRulesV1 } from './pack-schema.js';
import { assertRealContained } from './sets.js';

/**
 * Finding the component packs a project can use, and reading them, with no browser, host or
 * network. A pack comes from the caller, from the project's own `specimen.config.json`, or from a
 * dependency: one that ships its pack exports it as `./pack/*` (`docs/pack-format.md`), and a
 * linked workspace package's committed records are read from its own configuration, so they are
 * current before it is built.
 */

export type BriefRecord = PackComponent | PackComponentV1;
export type BriefRule = (PackRules | PackRulesV1)['rules'][number];

/** One library of a pack. */
export interface BriefLibrary {
	library: string;
	title?: string;
	package?: string;
	version?: string;
	/** The pack's directory, as shown to the caller. */
	pack: string;
	components: Map<string, BriefRecord>;
	rules: BriefRule[];
}

export interface BriefPackProblem {
	pack: string;
	code: string;
	message: string;
}

export interface BriefPackOptions {
	root: string;
	/** The project's configuration, when it is not `specimen.config.json`. */
	configFile?: string;
	/** Directories to read instead of looking for packs. */
	packs?: readonly string[];
	/**
	 * Read `packs` outside the repository too: for a person's own command line. A caller over MCP
	 * may name any path, so it is refused by default.
	 */
	anyPack?: boolean;
}

/** Where a pack is, and what its package says of it that committed records do not. */
interface PackLocation {
	directory: string;
	title?: string;
	package?: string;
	version?: string;
}

type Json = Record<string, unknown>;

export function briefError(
	code: string,
	message: string,
	suggestion: string,
	details?: Record<string, unknown>
): SpecimenHostError {
	const error: SpecimenHostError = new Error(message);
	return Object.assign(error, { code, suggestion, ...(details ? { details } : {}) });
}

const isObject = (value: unknown): value is Json =>
	typeof value === 'object' && value !== null && !Array.isArray(value);
const text = (value: unknown): string | undefined =>
	typeof value === 'string' && value ? value : undefined;

async function readJson(file: string): Promise<Json | undefined> {
	let source: string;
	try {
		source = await readFile(file, 'utf8');
	} catch {
		return undefined;
	}
	let value: unknown;
	try {
		value = JSON.parse(source);
	} catch {
		// The parser's own message quotes the file.
		throw new Error(`${basename(file)} is not valid JSON.`);
	}
	return isObject(value) ? value : undefined;
}

/** Whether paths stay in a directory, through any symbolic links. */
async function isInside(directory: string, ...paths: string[]): Promise<boolean> {
	try {
		for (const path of paths)
			if (path !== directory) await assertRealContained(directory, path, 'outside');
		return true;
	} catch {
		return false;
	}
}

/** What is read of a pack. */
const parts = (directory: string) => [join(directory, 'data'), join(directory, 'rules')];

const holdsPack = (directory: string) => parts(directory).every((part) => existsSync(part));

/** The directory a package exports as `./pack/*`. */
function exportedPack(manifest: Json, directory: string): string | undefined {
	const entry = isObject(manifest.exports) ? manifest.exports['./pack/*'] : undefined;
	const target = isObject(entry) ? (entry.default ?? entry.import) : entry;
	if (typeof target !== 'string' || !target.endsWith('/*')) return undefined;
	return resolve(directory, target.slice(0, -2));
}

/**
 * The pack a configuration names. Only its `pack` section is read: the rest may be mid-edit. What
 * it names must be `within` a directory when it is not the project's own: a dependency's package.
 */
async function configuredPack(file: string, within?: string): Promise<PackLocation | undefined> {
	const config = await readJson(file);
	const pack = isObject(config?.pack) ? config.pack : undefined;
	const committed = text(pack?.directory);
	if (!pack || !committed) return undefined;
	const directory = resolve(dirname(file), committed);
	if (!holdsPack(directory)) return undefined;
	const packageFile = resolve(dirname(file), text(pack.package) ?? 'package.json');
	if (within && !(await isInside(within, packageFile, ...parts(directory)))) return undefined;
	const manifest = await readJson(packageFile);
	return {
		directory,
		title: text(pack.title),
		package: text(manifest?.name),
		version: text(manifest?.version),
	};
}

/** A package's pack: its committed records in a checkout, or what it ships. */
async function packagePack(directory: string, within?: string): Promise<PackLocation | undefined> {
	const configured = await configuredPack(join(directory, 'specimen.config.json'), within);
	if (configured) return configured;
	const manifest = await readJson(join(directory, 'package.json'));
	const shipped = manifest && exportedPack(manifest, directory);
	if (!shipped || !holdsPack(shipped) || !(await isInside(directory, ...parts(shipped))))
		return undefined;
	return { directory: shipped, package: text(manifest.name), version: text(manifest.version) };
}

/** The directories from `root` up to its repository's, or up to the filesystem's root. */
function ancestors(root: string, untilRepository: boolean): string[] {
	const found: string[] = [];
	for (let at = root; ; at = dirname(at)) {
		found.push(at);
		if ((untilRepository && existsSync(join(at, '.git'))) || dirname(at) === at) return found;
	}
}

/** The installed packages a directory's `package.json` depends on, resolved as Node does. */
async function dependencies(directory: string): Promise<string[]> {
	const manifest = await readJson(join(directory, 'package.json'));
	if (!manifest) return [];
	const names = new Set(
		['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'].flatMap(
			(key) => (isObject(manifest[key]) ? Object.keys(manifest[key]) : [])
		)
	);
	const above = ancestors(directory, false);
	return [...names]
		.sort()
		.map((name) => above.map((at) => join(at, 'node_modules', name)).find(existsSync))
		.filter((found) => found !== undefined);
}

/** Every file under the pack's two directories: what else its root holds is not the pack's. */
async function packFiles(directory: string): Promise<Map<string, Uint8Array>> {
	const files = new Map<string, Uint8Array>();
	// Not `recursive`, which follows links to directories: one may lead out of the pack.
	const walk = async (at: string) => {
		for (const entry of await readdir(at, { withFileTypes: true })) {
			const file = join(at, entry.name);
			if (entry.isDirectory()) await walk(file);
			else if (entry.isFile() && entry.name.endsWith('.json'))
				files.set(relative(directory, file).split(sep).join('/'), await readFile(file));
		}
	};
	for (const part of parts(directory)) await walk(part);
	return files;
}

/** A pack's libraries, or an error naming what is wrong with it. */
async function readPack(location: PackLocation, shown: string): Promise<BriefLibrary[]> {
	const files = await packFiles(location.directory);
	const exported = [...files.keys()].some((path) => /^data\/[^/]+\/library\.json$/.test(path));
	const check = checkPack(files, { form: exported ? 'exported' : 'committed' });
	// How a committed file is laid out does not change what it says.
	const problems = check.problems.filter((problem) => exported || problem.code !== 'NOT_CANONICAL');
	const [first] = problems;
	if (first)
		throw briefError(
			first.code === 'FORMAT_UNSUPPORTED' ? 'FORMAT_UNSUPPORTED' : 'PACK_INVALID',
			`${problems.length} problem${problems.length === 1 ? '' : 's'}, the first ${first.code} at ${first.path}${first.at ?? ''}: ${first.message}`,
			''
		);
	const decoder = new TextDecoder();
	const parsed = <T>(path: string): T | undefined => {
		const bytes = files.get(path);
		return bytes && (JSON.parse(decoder.decode(bytes)) as T);
	};
	return check.libraries.map((library) => {
		const catalog = parsed<{ title: string; package: { name: string; version: string } }>(
			`data/${library}/library.json`
		);
		const records = [...files.keys()]
			.filter((path) => path.startsWith(`data/${library}/components/`))
			.map((path) => parsed<BriefRecord>(path) as BriefRecord)
			.sort((a, b) => (a.tag < b.tag ? -1 : 1));
		const title = catalog?.title ?? location.title;
		const name = catalog?.package.name ?? location.package;
		const version = catalog?.package.version ?? location.version;
		return {
			library,
			...(title === undefined ? {} : { title }),
			...(name === undefined ? {} : { package: name }),
			...(version === undefined ? {} : { version }),
			pack: shown,
			components: new Map(records.map((record) => [record.tag, record])),
			rules: parsed<{ rules: BriefRule[] }>(`rules/${library}.json`)?.rules ?? [],
		};
	});
}

/** The libraries the project can brief on, and the packs that were found and could not be read. */
export async function findBriefLibraries(
	options: BriefPackOptions
): Promise<{ libraries: BriefLibrary[]; problems: BriefPackProblem[] }> {
	const root = resolve(options.root);
	const shown = (path: string) => (relative(root, path) || '.').split(sep).join('/');
	const problems: BriefPackProblem[] = [];
	const locations: PackLocation[] = [];
	const locate = async (path: string, find: () => Promise<PackLocation | undefined>) => {
		try {
			const found = await find();
			if (found) locations.push(found);
			return found !== undefined;
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			// A directory is asked twice, for its pack and for what it depends on.
			if (!problems.some((problem) => problem.pack === shown(path)))
				problems.push({ pack: shown(path), code: 'JSON_INVALID', message });
			return true;
		}
	};
	let looked: string[];
	if (options.packs) {
		looked = options.packs.map((path) => resolve(root, path));
		const above = ancestors(root, true).at(-1) as string;
		const repository = existsSync(join(above, '.git')) ? above : root;
		for (const path of looked) {
			const allowed = options.anyPack || (await isInside(repository, path, ...parts(path)));
			const found =
				allowed &&
				(await locate(path, async () =>
					holdsPack(path)
						? { directory: path }
						: packagePack(path, options.anyPack ? undefined : repository)
				));
			if (!found)
				problems.push({
					pack: shown(path),
					code: 'PACK_NOT_FOUND',
					message: allowed
						? 'It holds no data/ and rules/ directories, and is no package that ships them.'
						: `It is outside ${repository}, where only the command line reads packs.`,
				});
		}
	} else {
		looked = ancestors(root, true);
		if (options.configFile !== undefined) {
			const file = resolve(root, options.configFile);
			const found = await locate(file, () => configuredPack(file));
			// A configuration with no `pack` is an ordinary one; a wrong path is the caller's mistake.
			const config = found ? undefined : await readJson(file);
			if (!found && (!config || config.pack !== undefined))
				problems.push({
					pack: shown(file),
					code: 'PACK_NOT_FOUND',
					message: config
						? 'Its pack section names no directory that holds data/ and rules/.'
						: 'No configuration could be read there.',
				});
		}
		for (const directory of looked) {
			await locate(directory, () => packagePack(directory));
			let installed: string[] = [];
			await locate(directory, async () => {
				installed = await dependencies(directory);
				return undefined;
			});
			for (const dependency of installed)
				await locate(dependency, () => packagePack(dependency, dependency));
		}
	}

	const libraries = new Map<string, BriefLibrary>();
	const read = new Set<string>();
	for (const location of locations) {
		const real = await realpath(location.directory);
		if (read.has(real)) continue;
		read.add(real);
		const pack = shown(location.directory);
		try {
			// The nearest copy of a library answers for it.
			for (const library of await readPack(location, pack))
				if (!libraries.has(library.library)) libraries.set(library.library, library);
		} catch (error) {
			const { code, message } = error as SpecimenHostError;
			problems.push({ pack, code: code ?? 'PACK_INVALID', message });
		}
	}
	if (libraries.size === 0) throw noPack(root, looked.map(shown), problems, options.packs);
	return { libraries: [...libraries.values()], problems };
}

function noPack(
	root: string,
	looked: string[],
	problems: BriefPackProblem[],
	named: readonly string[] | undefined
): SpecimenHostError {
	const broken = problems.filter((problem) => problem.code !== 'PACK_NOT_FOUND');
	const [first] = broken;
	if (first)
		return briefError(
			first.code === 'FORMAT_UNSUPPORTED' ? 'FORMAT_UNSUPPORTED' : 'PACK_INVALID',
			`No component pack could be read. ${first.pack}: ${first.message}`,
			first.code === 'FORMAT_UNSUPPORTED'
				? 'Update @lushly-dev/specimen to a version that reads this pack. Until then, read the stories and source of the library.'
				: 'Reinstall or rebuild the package that ships the pack, or name another with packs (--packs on the command line). Until then, read the stories and source of the library.',
			{ problems }
		);
	const why = problems.map((problem) => ` ${problem.pack}: ${problem.message}`).join('');
	return briefError(
		'PACK_NOT_FOUND',
		named
			? `No component pack could be read.${why}`
			: `No component pack found from ${root}: neither the project nor a package it depends on has one.${why}`,
		'Run from the package that depends on the component library, or name a pack with packs (--packs on the command line): a directory holding data/ and rules/, or a package that ships one. If the library has none, read its stories and source.',
		{ looked, problems }
	);
}
