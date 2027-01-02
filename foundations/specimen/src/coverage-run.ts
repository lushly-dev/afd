import { performance } from 'node:perf_hooks';
import type { LoadedConfig } from './config.js';
import {
	COVERAGE_OBLIGATIONS,
	type CoverageCase,
	computeCoverage,
	GUIDE_PREFIX,
	observedProperties,
	STATE_PREFIX,
} from './coverage.js';
import { computeGuideCoverage } from './guide-coverage.js';
import { computePatternCoverage, hasPatternCoverageScope } from './pattern-coverage.js';
import type { ComponentSchema } from './plugin.js';
import { DEFAULT_SUITE_WORKERS, pool, selectEntries } from './suite.js';
import type {
	CoverageRequest,
	CoverageRun,
	GateRun,
	Observation,
	SpecimenEntry,
	StoryOutcome,
} from './types.js';

type Observed = SpecimenEntry['observe'];

/** What a coverage run needs of the bench that runs it. */
export interface CoverageHost {
	config: LoadedConfig;
	prepare(): Promise<void>;
	inspect(id: string, timeoutMs?: number): Promise<ComponentSchema | null>;
	runStory(
		id: string,
		timeoutMs: number | undefined,
		observe: Observed
	): Promise<{ outcome: StoryOutcome; observation: Observation | null }>;
	runGate?(id: string, timeoutMs: number | undefined): Promise<GateRun>;
	render(
		id: string,
		checkpoint: string,
		timeoutMs: number | undefined,
		observe: Observed
	): Promise<Observation | null>;
}

/** What one pass over the selected cases gathered. */
export interface CollectedCases<T = CoverageCase> {
	entries: SpecimenEntry[];
	schemas: ComponentSchema[];
	cases: T[];
	/** Captures taken only for a guide claim at an earlier checkpoint. */
	guideCases: T[];
	failed: CoverageRun['cases']['failed'];
	skipped: number;
	workers: number;
}

/** The tags a run reads, every one or one, each with the case that names it, if any. */
function schemaTags(config: LoadedConfig, component?: string): [string, string | undefined][] {
	// A plugin may know more than the manifest, but only of a component a case names.
	const named = config.config.plugins?.length
		? new Map(
				config.entries.flatMap((entry) =>
					entry.component ? [[entry.component, entry.id] as const] : []
				)
			)
		: new Map<string, string>();
	const tags = [...new Set([...Object.keys(config.schemas), ...named.keys()])];
	const wanted = component ? tags.filter((tag) => tag === component) : tags;
	if (component && !wanted.length)
		throw new Error(
			`No schema describes ${component}. Configure a custom elements manifest that does.`
		);
	return wanted.map((tag) => [tag, named.get(tag)]);
}

const TRANSIENT_INSPECT_ERROR = /Specimen(?: host \S+)? deadline exceeded|net::ERR_NO_BUFFER_SPACE/;

/** Whether an `inspect` failure is a transient load or socket error worth one retry (#2767, #2751). */
export function isTransientInspectError(error: unknown): boolean {
	const message = error instanceof Error ? error.message : String(error);
	return TRANSIENT_INSPECT_ERROR.test(message);
}

/** Run an `inspect` call, retrying at most once on a transient deadline or socket error. */
export async function retryTransientInspect<T>(run: () => Promise<T>): Promise<T> {
	try {
		return await run();
	} catch (error) {
		if (!isTransientInspectError(error)) throw error;
		return await run();
	}
}

/** The schemas a run reads: the manifest's, or a plugin's from inspecting a case that names it. */
export async function runSchemas(
	{ config, inspect }: Pick<CoverageHost, 'config' | 'inspect'>,
	tags: [string, string | undefined][] = schemaTags(config),
	options: { workers?: number; timeoutMs?: number } = {}
): Promise<ComponentSchema[]> {
	const workers = options.workers ?? config.config.test?.workers ?? DEFAULT_SUITE_WORKERS;
	return (
		await pool(
			tags,
			workers,
			async ([tag, id]) =>
				(id && (await retryTransientInspect(() => inspect(id, options.timeoutMs)))) ||
				config.schemas[tag]
		)
	).filter((schema) => schema !== undefined);
}

interface CollectionOptions {
	entries?: SpecimenEntry[];
	schemas?: ComponentSchema[];
	onCaseComplete?: () => void;
}

/** Run each entry once, and keep the captures of those that passed. */
export function collectCases(
	host: CoverageHost,
	request: CoverageRequest,
	options: CollectionOptions = {}
): Promise<CollectedCases> {
	return collectMappedCases(host, request, options, (item) => item);
}

/** Reduce each capture before storing it so comparison passes need no observation buffer. */
export async function collectMappedCases<T>(
	host: CoverageHost,
	request: CoverageRequest,
	options: CollectionOptions,
	retain: (item: CoverageCase) => T
): Promise<CollectedCases<T>> {
	const { config, prepare, runStory, render } = host;
	const tags = options.schemas ? [] : schemaTags(config, request.component);
	const entries =
		options.entries ??
		selectEntries(config.entries, request.filter, config.root, config.config.pack?.library);
	if (!entries.length) throw new Error('No specimen or retained story matches the filter.');
	const workers = request.workers ?? config.config.test?.workers ?? DEFAULT_SUITE_WORKERS;
	await prepare();
	const { timeoutMs } = request;
	const schemas = options.schemas ?? (await runSchemas(host, tags, { workers, timeoutMs }));
	const observe = observedProperties(schemas);
	const failed: CoverageRun['cases']['failed'] = [];
	let skipped = 0;
	const cases: T[] = [];
	const guideCases: T[] = [];
	await pool(entries, workers, async ({ id, story }) => {
		try {
			if (story) {
				const { outcome, observation } = await runStory(id, timeoutMs, observe);
				if (outcome.status === 'failed')
					failed.push({ id, message: outcome.failures[0]?.message ?? 'The story failed.' });
				else if (outcome.status !== 'passed' || !observation) skipped++;
				else cases.push(retain({ id, observation }));
				return;
			}
			const observation = await render(id, 'after-run', timeoutMs, observe);
			if (!observation) return;
			cases.push(retain({ id, observation }));
			// A claim about an earlier checkpoint needs that checkpoint's own capture. One taken only
			// for a guide claim is evidence for `guides@1` alone, so adding guides never adds a
			// capture to `schema-partitions@1`.
			const earlier = (guide: boolean) =>
				new Set(
					observation.channels.evidence.claims
						.filter(
							(claim) =>
								!claim.obligation.startsWith(STATE_PREFIX) &&
								claim.obligation.startsWith(GUIDE_PREFIX) === guide
						)
						.map((claim) => claim.checkpoint)
						.filter((checkpoint) => checkpoint !== 'after-run')
				);
			const partitions = earlier(false);
			const guideOnly = [...earlier(true)].filter((checkpoint) => !partitions.has(checkpoint));
			for (const [checkpoints, into] of [
				[partitions, cases],
				[guideOnly, guideCases],
			] as const)
				for (const checkpoint of checkpoints) {
					const capture = await render(id, checkpoint, timeoutMs, observe);
					if (capture) into.push(retain({ id, observation: capture }));
				}
		} catch (error) {
			failed.push({ id, message: error instanceof Error ? error.message : String(error) });
		} finally {
			options.onCaseComplete?.();
		}
	});
	return { entries, schemas, cases, guideCases, failed, skipped, workers };
}

/** Run the selected cases, and report each component's required partitions at the level earned. */
export async function runCoverage(
	host: CoverageHost,
	request: CoverageRequest
): Promise<CoverageRun> {
	const { config } = host;
	const started = performance.now();
	const { entries, schemas, cases, guideCases, failed, skipped, workers } = await collectCases(
		host,
		request
	);
	const waivers = config.config.coverage?.waivers;
	const { unusedWaivers, ...report } = computeCoverage(schemas, cases, waivers);
	// Its own set: present when the project has guides or a case claims a statement.
	const claimsGuide = [...cases, ...guideCases].some(({ observation }) =>
		observation.channels.evidence.claims.some((claim) => claim.obligation.startsWith(GUIDE_PREFIX))
	);
	const guides =
		config.guides || claimsGuide
			? computeGuideCoverage(config.guides, schemas, [...cases, ...guideCases], request.component)
			: undefined;
	const patterns =
		(hasPatternCoverageScope(config) || request.pattern !== undefined) && host.runGate
			? await computePatternCoverage({
					config,
					...(request.component !== undefined ? { component: request.component } : {}),
					...(request.pattern !== undefined ? { pattern: request.pattern } : {}),
					workers,
					...(request.timeoutMs !== undefined ? { timeoutMs: request.timeoutMs } : {}),
					runGate: host.runGate,
				})
			: undefined;
	return {
		obligations: COVERAGE_OBLIGATIONS,
		...report,
		waivers: {
			version: waivers?.version ?? null,
			unused: request.component
				? unusedWaivers.filter((entry) => entry.component === request.component)
				: unusedWaivers,
		},
		...(guides ? { guides } : {}),
		...(patterns ? { patterns } : {}),
		cases: {
			total: entries.length,
			passed: new Set(cases.map((item) => item.id)).size,
			failed: failed.sort((a, b) => a.id.localeCompare(b.id, 'en-US')),
			skipped,
		},
		workers,
		elapsedMs: performance.now() - started,
	};
}
