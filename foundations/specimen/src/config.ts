import { createHash } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { readFile, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { type LoadedGuides, loadGuides } from './guides.js';
import { type JobSource, loadJobSourceModule } from './job-source.js';
import { type JobValidationResult, validateJobEntries } from './jobs.js';
import { readManifest, readManifestMethods, readManifestProtectedFields } from './manifest.js';
import { attachCopies, themeStylesheetText } from './pattern-copies.js';
import {
	type SynthesizedGateCase,
	synthesizeCopyGateCases,
	synthesizeGateCases,
} from './pattern-gates.js';
import { DEFAULT_PATTERNS_DIRECTORY, type LoadedPatterns, loadPatterns } from './patterns.js';
import type { ComponentSchema } from './plugin.js';
import { type Discovery, discoverNativeBindings, discoverStories } from './stories.js';
import type { BenchConfig, BenchOptions, SpecimenContext, SpecimenEntry } from './types.js';
import { parseConfig, parseContext } from './validate.js';

/** The context axes the host emulates over CDP, so a story sees them as a real browser would. */
export const HOST_EMULATES = [
	'viewport',
	'pixel-ratio',
	'color-scheme',
	'contrast',
	'reduced-motion',
	'pointer',
	'locale',
];
export const defaultContext: SpecimenContext = {
	viewport: { width: 1280, height: 720 },
	theme: 'light',
	locale: 'en-US',
	reducedMotion: 'no-preference',
	motion: 'natural',
};
export function resolveContext(value: Partial<SpecimenContext> = {}): SpecimenContext {
	return parseContext({ ...defaultContext, ...value }) as SpecimenContext;
}
export interface LoadedConfig {
	root: string;
	file: string;
	config: BenchConfig;
	/** Native specimens and discovered stories, in that order. */
	entries: SpecimenEntry[];
	modules: Record<string, string>;
	digest: string;
	/** CSF compatibility mode: what discovery found, including its problems. */
	stories?: { discovery: Discovery; preview?: string };
	/** Plugin modules, in configuration order. */
	plugins: string[];
	/** Component schemas from the configured custom elements manifest, by tag. */
	schemas: Record<string, ComponentSchema>;
	/** The configured custom elements manifest file, when present. */
	manifestFile?: string | null;
	/** SHA-256 hex digest of the manifest bytes loaded into `schemas`. */
	manifestDigest?: string | null;
	/** The directory a schema's `module` is relative to. */
	manifestDirectory: string | null;
	/** Each tag's protected fields, which its schema lists as properties; the state checks skip them. */
	protectedFields?: Record<string, string[]>;
	/** Directories served at the page's origin, as absolute paths and URL prefixes. */
	staticDirs: { from: string; to: string }[];
	/** The performance baselines file, which recording may create. */
	baselines?: string;
	/** The configured guide files and guide sources' rules, with what the static checks found. */
	guides?: LoadedGuides;
	/** Local pattern files, offline `patternSources`, and static pattern validation findings. */
	patterns?: LoadedPatterns;
	/** Synthesized native gate cases derived from valid bound setup cases and patterns. */
	gateCases?: SynthesizedGateCase[];
	/** Configured Node-side job source modules, resolved inside root. */
	jobSourceModules: string[];
	/** Precomputed static validation findings for job entries. */
	jobValidation?: JobValidationResult;
}
export const digest = (value: string | Uint8Array): string =>
	createHash('sha256').update(value).digest('hex');
/** The module id the project annotations (a retained story's preview) are bundled under. */
export const PREVIEW_MODULE = '$preview';
/** Plugin modules are bundled as `$plugin:0`, `$plugin:1`, … in configuration order. */
export const PLUGIN_MODULE = '$plugin:';

/** What the page bundles: every entry's module, and the project annotations when stories have them. */
export function bundled(config: LoadedConfig): {
	entries: SpecimenEntry[];
	modules: Record<string, string>;
} {
	return {
		entries: config.entries,
		modules: {
			...config.modules,
			...(config.stories?.preview ? { [PREVIEW_MODULE]: config.stories.preview } : {}),
			...Object.fromEntries(
				config.plugins.map((path, index) => [`${PLUGIN_MODULE}${index}`, path])
			),
		},
	};
}

function inside(root: string, path: string, label: string): string {
	const relativePath = relative(root, path);
	if (relativePath === '..' || relativePath.startsWith(`..${sep}`) || isAbsolute(relativePath))
		throw new Error(`Specimen module escapes the configured root: ${label}`);
	return path;
}

export async function loadConfig(options: BenchOptions): Promise<LoadedConfig> {
	const root = await realpath(options.root);
	const file = resolve(root, options.configFile ?? 'specimen.config.json');
	const text = await readFile(file, 'utf8');
	return resolveConfig({ root, file, text, config: parseConfig(JSON.parse(text)) }, options);
}

/** Resolve a parsed configuration against `root`, a real path, as the one `file` holds. */
export async function resolveConfig(
	{ root, file, text, config }: { root: string; file: string; text: string; config: BenchConfig },
	options: Pick<BenchOptions, 'jobSources'> = {}
): Promise<LoadedConfig> {
	const modules: Record<string, string> = {};
	const entries: SpecimenEntry[] = [];
	for (const entry of config.specimens ?? []) {
		if (Object.hasOwn(modules, entry.id)) throw new Error(`Duplicate specimen id: ${entry.id}`);
		modules[entry.id] = inside(
			root,
			await realpath(resolve(dirname(file), entry.module)),
			entry.module
		);
		entries.push(entry);
	}
	let stories: LoadedConfig['stories'];
	if (config.stories) {
		const discovery = await discoverStories(root, dirname(file), config);
		for (const entry of discovery.entries) {
			if (Object.hasOwn(modules, entry.id)) {
				discovery.errors.push({
					importPath: entry.module,
					exportName: entry.exportName,
					code: 'DUPLICATE_ID',
					message: `Duplicate specimen id '${entry.id}': a native specimen and ${entry.module}#${entry.exportName}`,
				});
				continue;
			}
			modules[entry.id] = inside(root, resolve(root, entry.module), entry.module);
			entries.push(entry);
		}
		stories = {
			discovery,
			...(config.preview === undefined
				? {}
				: {
						preview: inside(
							root,
							await realpath(resolve(dirname(file), config.preview)),
							config.preview
						),
					}),
		};
	}
	const plugins: string[] = [];
	for (const plugin of config.plugins ?? [])
		plugins.push(inside(root, await realpath(resolve(dirname(file), plugin)), plugin));
	let schemas: Record<string, ComponentSchema> = {};
	let methods: Record<string, string[]> = {};
	let protectedFields: Record<string, string[]> = {};
	let manifestFile: string | null = null;
	let manifestDigest: string | null = null;
	let manifestDirectory: string | null = null;
	if (config.manifest) {
		const manifest = inside(
			root,
			await realpath(resolve(dirname(file), config.manifest)),
			config.manifest
		);
		const manifestText = await readFile(manifest, 'utf8');
		const parsed = JSON.parse(manifestText);
		schemas = Object.fromEntries(readManifest(parsed));
		methods = Object.fromEntries(readManifestMethods(parsed));
		protectedFields = Object.fromEntries(readManifestProtectedFields(parsed));
		manifestFile = manifest;
		manifestDigest = digest(manifestText);
		manifestDirectory = dirname(manifest);
	}
	const staticDirs: LoadedConfig['staticDirs'] = [];
	for (const entry of config.staticDirs ?? []) {
		const { from, to } = typeof entry === 'string' ? { from: entry, to: '/' } : entry;
		staticDirs.push({ from: inside(root, await realpath(resolve(dirname(file), from)), from), to });
	}
	const guideSources: string[] = [];
	for (const source of config.guideSources ?? [])
		guideSources.push(inside(root, await realpath(resolve(dirname(file), source)), source));
	const guides =
		config.guides || config.guideSources
			? await loadGuides(
					root,
					dirname(file),
					config.guides ?? [],
					schemas,
					plugins.length > 0,
					guideSources,
					methods,
					protectedFields
				)
			: undefined;
	const nativeCandidates: { id: string; file: string; exportName: string }[] = [];
	const fileTextCache = new Map<string, string>();
	for (const entry of entries) {
		if (entry.story !== undefined || entry.job !== undefined) continue;
		if (entry.patternSetup !== undefined && entry.contexts !== undefined) continue;
		const moduleFile = modules[entry.id];
		if (!moduleFile) continue;
		let source = fileTextCache.get(moduleFile);
		if (source === undefined) {
			source = await readFile(moduleFile, 'utf8').catch(() => '');
			fileTextCache.set(moduleFile, source);
		}
		if (source.includes('patternSetup') || source.includes('contexts')) {
			nativeCandidates.push({ id: entry.id, file: moduleFile, exportName: entry.exportName });
		}
	}
	const nativeBindings = await discoverNativeBindings(nativeCandidates);
	const allExtractedBindings = [...(stories?.discovery.patternBindings ?? []), ...nativeBindings];
	const defaultPatternsDir = resolve(dirname(file), DEFAULT_PATTERNS_DIRECTORY);
	const hasDefaultPatternsDir =
		existsSync(defaultPatternsDir) && statSync(defaultPatternsDir).isDirectory();
	const effectivePatternSources = (() => {
		const configured = config.patternSources ? [...config.patternSources] : [];
		if (
			config.defaults !== undefined &&
			!configured.some((source) => source === 'afd-defaults' || source.startsWith('afd-defaults@'))
		) {
			configured.push(config.defaults);
		}
		return configured.length > 0 ? configured : undefined;
	})();
	const needsPatterns =
		config.patterns !== undefined ||
		effectivePatternSources !== undefined ||
		hasDefaultPatternsDir ||
		Boolean(guides?.components.some((guide) => guide.implements && guide.implements.length > 0)) ||
		entries.some((entry) => entry.patternSetup !== undefined) ||
		allExtractedBindings.length > 0;
	const patterns = needsPatterns
		? await loadPatterns({
				root,
				configFile: file,
				...(config.patterns === undefined ? {} : { patterns: config.patterns }),
				...(effectivePatternSources === undefined
					? {}
					: { patternSources: effectivePatternSources }),
				...(config.pack?.library === undefined ? {} : { localLibrary: config.pack.library }),
				...(guides ? { guides } : {}),
				entries,
				...(allExtractedBindings.length > 0 ? { storyBindings: allExtractedBindings } : {}),
			})
		: undefined;
	if (patterns) {
		for (const entry of entries) {
			const extracted = patterns.storySetups[entry.id];
			if (!extracted) continue;
			if (entry.patternSetup === undefined && extracted.patternSetup !== undefined)
				entry.patternSetup = extracted.patternSetup;
			if (entry.contexts === undefined && extracted.contexts !== undefined)
				entry.contexts = extracted.contexts;
		}
	}
	const setupGateCases = patterns
		? synthesizeGateCases({
				root,
				entries,
				patterns,
				guides,
				...(config.pack?.library === undefined ? {} : { localLibrary: config.pack.library }),
			})
		: undefined;
	if (patterns && setupGateCases)
		await attachCopies(
			root,
			patterns,
			entries,
			new Set([...entries.map((entry) => entry.id), ...setupGateCases.map((item) => item.id)])
		);
	const gateCases =
		patterns && setupGateCases
			? [
					...setupGateCases,
					...synthesizeCopyGateCases({
						root,
						entries,
						patterns,
						...(config.pack?.library === undefined ? {} : { localLibrary: config.pack.library }),
						taken: new Set([
							...entries.map((entry) => entry.id),
							...setupGateCases.map((item) => item.id),
						]),
						theme: patterns.copies?.some((copy) => copy.record.setup !== undefined)
							? await themeStylesheetText(file, config.pack?.themeStylesheet)
							: null,
					}),
				]
			: undefined;
	const jobSourceModules: string[] = [];
	for (const source of config.jobSources ?? [])
		jobSourceModules.push(inside(root, await realpath(resolve(dirname(file), source)), source));
	const loadedJobSources: JobSource[] = [...(options.jobSources ?? [])];
	for (const modulePath of jobSourceModules) {
		loadedJobSources.push(...(await loadJobSourceModule(modulePath)));
	}
	const hasJobs = entries.some((entry) => entry.job !== undefined);
	const jobValidation = hasJobs
		? await validateJobEntries(entries, loadedJobSources, root, dirname(file), undefined, {
				hasPlugins: plugins.length > 0,
			})
		: undefined;
	const baselines = config.profile?.baselines;
	return {
		root,
		file,
		config,
		...(baselines
			? {
					baselines: inside(
						root,
						join(await realpath(dirname(resolve(dirname(file), baselines))), basename(baselines)),
						baselines
					),
				}
			: {}),
		entries,
		modules,
		digest: digest(text),
		plugins,
		schemas,
		manifestFile,
		manifestDigest,
		manifestDirectory,
		protectedFields,
		staticDirs,
		jobSourceModules,
		...(stories ? { stories } : {}),
		...(guides ? { guides } : {}),
		...(patterns ? { patterns } : {}),
		...(gateCases ? { gateCases } : {}),
		...(jobValidation ? { jobValidation } : {}),
	};
}
