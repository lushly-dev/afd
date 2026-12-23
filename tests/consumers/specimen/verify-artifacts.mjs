#!/usr/bin/env node
/**
 * Specimen packed-artifact consumers (platform migration Phase 3).
 *
 * Packs the Specimen foundation, AFD integration, CLI endpoint and the AFD core/server peers
 * from built workspace packages, then installs them in temporary projects outside the workspace's
 * dependency resolution: native-only (integration absent), requested-but-unavailable integration,
 * integration present, missing peers and incompatible Specimen/AFD peers. Requires Chromium for
 * the native render/build cases. Local tarballs only: this is not registry installation evidence.
 *
 * Usage: pnpm -F @lushly-dev/specimen-cli... build
 *        node tests/consumers/specimen/verify-artifacts.mjs [--output <directory>]
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, realpathSync, rmSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import semver from 'semver';
import { execTool, spawnTool, tarCommand } from '../../../scripts/release/exec-tool.mjs';
import {
	assertOverridesApplied,
	peerIssue,
	startOfflineRegistry,
	writeConsumer,
} from '../pnpm.mjs';

const repository = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const outputIndex = process.argv.indexOf('--output');
const consumers = await realpath(await mkdtemp(join(tmpdir(), 'afd-specimen-consumers-')));
// A failed run keeps its consumers for inspection; a passing one leaves nothing behind.
process.on('exit', (code) => {
	if (code === 0) rmSync(consumers, { recursive: true, force: true });
});
const output = outputIndex > 0 ? resolve(process.argv[outputIndex + 1]) : consumers;
const artifacts = join(consumers, 'artifacts');
await mkdir(artifacts, { recursive: true });
await mkdir(output, { recursive: true });
const fixtures = join(repository, 'foundations/specimen/fixtures');
// The prebuilt host for this platform: the source build (or SPECIMEN_HOST_BINARY) staged into its
// package, which every consumer below installs. No consumer sees SPECIMEN_HOST_BINARY, so each
// render proves the packaged host is found. Windows executables carry `.exe`.
const hostExecutable = process.platform === 'win32' ? 'specimen-host.exe' : 'specimen-host';
const hostBinary =
	process.env.SPECIMEN_HOST_BINARY ??
	join(repository, 'foundations/specimen/host/target/release', hostExecutable);
assert(
	existsSync(hostBinary),
	'build the Specimen host first: pnpm -F @lushly-dev/specimen build:host'
);
delete process.env.SPECIMEN_HOST_BINARY;
// `pnpm` scripts put the workspace's hoisted store on NODE_PATH, where its own packages resolve.
delete process.env.NODE_PATH;
const hostSuffix = `${process.platform}-${process.arch}${process.platform === 'linux' ? '-gnu' : ''}`;
const hostPackage = `@lushly-dev/specimen-host-${hostSuffix}`;
const hostPackages = [
	'darwin-arm64',
	'darwin-x64',
	'linux-arm64-gnu',
	'linux-x64-gnu',
	'win32-x64',
].map((suffix) => `@lushly-dev/specimen-host-${suffix}`);
assert(hostPackages.includes(hostPackage), `no prebuilt host package for ${hostSuffix}`);
execFileSync(
	process.execPath,
	[join(repository, 'foundations/specimen/host/stage.mjs'), hostSuffix, '--binary', hostBinary],
	{ stdio: 'inherit' }
);
const tsc = join(repository, 'node_modules/typescript/bin/tsc');
const typeRoots = join(repository, 'node_modules/@types');
const sources = [
	'packages/core',
	'packages/server',
	'foundations/specimen',
	`foundations/specimen/packages/host-${hostSuffix}`,
	'integrations/specimen-afd',
	'endpoints/specimen-cli',
];
const forbiddenFamilies = /@lushly-dev\+(?:afd|fast|violet|specimen-afd|specimen-cli)/;
const checks = [];
const passed = (name) => {
	checks.push(name);
	console.log(`ok - ${name}`);
};

const packs = {};
for (const path of sources) {
	const manifest = JSON.parse(await readFile(join(repository, path, 'package.json'), 'utf8'));
	// The host package carries a binary, which its prepack checks, rather than a dist.
	const built = manifest.name === hostPackage ? `bin/${hostExecutable}` : 'dist';
	assert(existsSync(join(repository, path, built)), `${path} is not built`);
	execTool('pnpm', ['pack', '--pack-destination', artifacts], {
		cwd: join(repository, path),
		stdio: 'pipe',
	});
	packs[manifest.name] = join(
		artifacts,
		`${manifest.name.replace('@', '').replace('/', '-')}-${manifest.version}.tgz`
	);
	assert(existsSync(packs[manifest.name]), `missing tarball for ${manifest.name}`);
}
const file = (name) => `file:${packs[name]}`;
const packedManifest = (name) =>
	JSON.parse(
		execFileSync(tarCommand(), ['-xzOf', packs[name], 'package/package.json'], { encoding: 'utf8' })
	);

const registry = await startOfflineRegistry(repository);
// The other platforms' hosts are not packed here, so their optional dependencies are removed.
const otherHosts = Object.fromEntries(
	hostPackages.filter((name) => name !== hostPackage).map((name) => [name, '-'])
);
async function install(
	name,
	dependencies,
	{ expected = true, overrides = false, optional = true } = {}
) {
	const root = join(consumers, name);
	await mkdir(root, { recursive: true });
	const manifest = { name, private: true, type: 'module', dependencies };
	const pins = {
		...otherHosts,
		...(overrides
			? Object.fromEntries(Object.keys(packs).map((key) => [key, file(key)]))
			: {
					// Keep the server's dependency local before the candidate is published,
					// while preserving the root peer versions tested by the negative cases.
					'@lushly-dev/afd-server>@lushly-dev/afd-core': file('@lushly-dev/afd-core'),
					[hostPackage]: file(hostPackage),
				}),
	};
	await writeConsumer(root, manifest, pins);
	const result = spawnTool(
		'pnpm',
		[
			'install',
			'--ignore-scripts',
			'--prefer-offline',
			'--strict-peer-dependencies',
			'--config.auto-install-peers=false',
			...(optional ? [] : ['--no-optional']),
		],
		{ cwd: root, encoding: 'utf8', env: registry.env() }
	);
	const log = `${result.stdout}${result.stderr}`;
	await writeFile(join(root, 'install.log'), log);
	assert.equal(result.status === 0, expected, `${name} install outcome:\n${log}`);
	if (result.status === 0) assertOverridesApplied(root, pins);
	if (result.status === 0) installBrowser(root);
	return { root, log };
}
/**
 * A consumer resolves Specimen's Playwright range on its own, so it can get a newer Playwright than
 * the workspace, with a newer browser. As a user would, install the headless shell that the
 * consumer's own Playwright names, resolved the way the host resolves it.
 */
function installBrowser(root) {
	const specimen = join(root, 'node_modules/@lushly-dev/specimen/package.json');
	if (!existsSync(specimen)) return;
	const playwright = createRequire(realpathSync(specimen)).resolve('playwright/package.json');
	const core = dirname(createRequire(playwright).resolve('playwright-core/package.json'));
	// Installing collects every browser Playwright thinks unused; keep the workspace's own.
	execFileSync(process.execPath, [join(core, 'cli.js'), 'install', '--only-shell', 'chromium'], {
		cwd: root,
		stdio: 'inherit',
		env: { ...process.env, PLAYWRIGHT_SKIP_BROWSER_GC: '1' },
	});
}
function typecheck(cwd) {
	execFileSync(
		process.execPath,
		[
			tsc,
			'--noEmit',
			'--strict',
			'--skipLibCheck',
			'false',
			'--module',
			'NodeNext',
			'--moduleResolution',
			'NodeNext',
			'--target',
			'ES2024',
			'--lib',
			'ES2024,DOM,DOM.Iterable',
			'--types',
			'node',
			'--typeRoots',
			typeRoots,
			'consumer.ts',
		],
		{ cwd, stdio: 'inherit' }
	);
}

// Packed manifests: portable ranges, no workspace protocol, native has no cross-family edges.
const sourceManifest = async (path) =>
	JSON.parse(await readFile(join(repository, path, 'package.json'), 'utf8'));
const specimenManifest = await sourceManifest('foundations/specimen');
const specimenVersion = specimenManifest.version;
// Specimen's schemas reach afd-server's types through specimen-afd, so the application supplies
// the one copy of Zod both use (#2628): every consumer below installs it beside Specimen.
const zodRange = specimenManifest.peerDependencies.zod;
const zod = { zod: zodRange };
// Vite (the static build) and the test helpers (`@lushly-dev/specimen/test`) are optional peers
// (#1787): a project installs them only for the part that needs them.
const optionalPeers = Object.fromEntries(
	Object.entries(specimenManifest.peerDependencies).filter(
		([name]) => specimenManifest.peerDependenciesMeta?.[name]?.optional === true
	)
);
assert.deepEqual(Object.keys(optionalPeers).sort(), [
	'@testing-library/dom',
	'@testing-library/jest-dom',
	'@testing-library/user-event',
	'@types/chai',
	'@vitest/expect',
	'@vitest/spy',
	'chai',
	'vite',
]);
const optionalPeerStore =
	/^(?:vite@|chai@|@testing-library\+|@vitest\+(?:expect|spy)@|@types\+chai@)/;
const integrationPeers = (await sourceManifest('integrations/specimen-afd')).peerDependencies;
const native = packedManifest('@lushly-dev/specimen');
assert.equal(native.version, specimenVersion);
assert.equal(native.bin, undefined);
assert.deepEqual(native.peerDependencies, { ...zod, ...optionalPeers });
assert.deepEqual(
	native.peerDependenciesMeta,
	Object.fromEntries(Object.keys(optionalPeers).map((name) => [name, { optional: true }]))
);
assert.deepEqual(Object.keys(native.dependencies).sort(), ['axe-core', 'playwright']);
assert.deepEqual(
	native.optionalDependencies,
	Object.fromEntries(hostPackages.map((name) => [name, specimenVersion]))
);
assert.deepEqual(Object.keys(native.exports), [
	'.',
	'./types',
	'./schema',
	'./evidence',
	'./preview',
	'./test',
	'./pack',
	'./defaults',
	'./pack/*.schema.json',
	'./guide/*.schema.json',
	'./pattern.schema.json',
]);
assert(!Object.keys(native.dependencies).some((name) => name.startsWith('@lushly-dev/')));
assert.equal(native.dependencies.zod, undefined, 'zod is a peer of Specimen, not a dependency');
assert(!Object.keys(native.scripts ?? {}).some((key) => /install|prepare/.test(key)));
const integration = packedManifest('@lushly-dev/specimen-afd');
// Every runtime import of the integration is a peer, Zod included: it has no dependencies.
assert.equal(integration.dependencies, undefined);
assert.deepEqual(Object.keys(integrationPeers), [
	'@lushly-dev/specimen',
	'@lushly-dev/afd-core',
	'@lushly-dev/afd-server',
	'zod',
]);
assert.equal(integrationPeers.zod, zodRange);
// Its Specimen peer is `workspace:^`, which pack writes as the version it was built against (#1066).
assert.equal(integrationPeers['@lushly-dev/specimen'], 'workspace:^');
const packedPeers = { ...integrationPeers, '@lushly-dev/specimen': `^${specimenVersion}` };
assert.deepEqual(integration.peerDependencies, packedPeers);
const cli = packedManifest('@lushly-dev/specimen-cli');
// AFD ranges stated here, not read from the manifests: the integration needs afd-core 2.5.0's
// AFD_OUTPUT_BUDGET_META_KEY and afd-server's ./direct, and must also accept AFD 3 (#2885).
for (const afd of ['@lushly-dev/afd-core', '@lushly-dev/afd-server'])
	for (const [range, owner] of [
		[integration.peerDependencies[afd], 'specimen-afd peer'],
		[cli.dependencies[afd], 'specimen-cli dependency'],
	]) {
		assert(semver.satisfies('2.5.0', range), `${owner} ${afd}@${range} rejects 2.5.0`);
		assert(semver.satisfies('3.0.0', range), `${owner} ${afd}@${range} rejects 3.0.0`);
		assert(!semver.satisfies('2.4.0', range), `${owner} ${afd}@${range} admits 2.4.0`);
	}
assert.deepEqual(cli.bin, { specimen: './dist/bin.js' });
// The CLI is an application: it supplies the Zod that Specimen, specimen-afd and afd-server peer.
assert.equal(cli.dependencies.zod, zodRange);
const host = packedManifest(hostPackage);
assert.equal(host.version, native.version);
assert.equal(host.scripts?.install ?? host.scripts?.postinstall, undefined);
const hostFiles = execFileSync(tarCommand(), ['-tvzf', packs[hostPackage]], { encoding: 'utf8' })
	.trim()
	.split(/\r?\n/);
assert.deepEqual(hostFiles.map((line) => line.split(/\s+/).at(-1)).sort(), [
	'package/LICENSE',
	'package/README.md',
	`package/bin/${hostExecutable}`,
	'package/package.json',
]);
assert.match(
	hostFiles.find((line) => line.endsWith(`bin/${hostExecutable}`)),
	/^-rwx/,
	'the packed host is executable'
);
for (const manifest of [native, integration, cli, host])
	assert(!JSON.stringify(manifest).includes('workspace:'), `${manifest.name} leaks workspace:`);
const nativeFiles = execFileSync(tarCommand(), ['-tzf', packs['@lushly-dev/specimen']], {
	encoding: 'utf8',
})
	.trim()
	.split(/\r?\n/);
assert(!nativeFiles.some((path) => /(?:commands|cli|bin)\.(?:js|d\.ts)$/.test(path)));
passed(
	'packed manifests: native has no cross-family edge, peers keep their ranges, build and test helpers are optional peers, no workspace:'
);
passed(`packed ${hostPackage}: an executable host at Specimen's version, and nothing else`);

// Native only: integration and every other family absent.
const { root: nativeRoot } = await install('native-only', {
	'@lushly-dev/specimen': file('@lushly-dev/specimen'),
	...zod,
});
const installed = await readdir(join(nativeRoot, 'node_modules/.pnpm'));
assert(!installed.some((name) => forbiddenFamilies.test(name)), installed.join('\n'));
assert(!installed.some((name) => optionalPeerStore.test(name)), installed.join('\n'));
// Windows shortens long store directory names to a prefix and a hash, so read the package each holds.
const installedHosts = [];
for (const name of installed.filter((entry) => entry.includes('specimen-host'))) {
	const scope = join(nativeRoot, 'node_modules/.pnpm', name, 'node_modules/@lushly-dev');
	for (const host of await readdir(scope))
		if (host.startsWith('specimen-host-')) installedHosts.push(`@lushly-dev/${host}`);
}
assert.deepEqual(installedHosts, [hostPackage], 'only this platform’s host is installed');
await cp(fixtures, join(nativeRoot, 'fixtures'), { recursive: true });
passed(
	'native-only install graph contains no AFD, FAST-AF, Violet or Specimen integration/endpoint, and no optional peer'
);

await writeFile(
	join(nativeRoot, 'cold.mjs'),
	`import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { registerHooks } from 'node:module';
registerHooks({
	resolve(specifier, context, next) {
		assert(!/^(?:vite|playwright|@lushly-dev\\/(?:afd|fast|violet|specimen-afd|specimen-cli))/.test(specifier), 'forbidden cold dependency: ' + specifier);
		return next(specifier, context);
	},
});
const { createSpecimenBench } = await import('@lushly-dev/specimen');
const bench = await createSpecimenBench({ root: fileURLToPath(new URL('./fixtures/', import.meta.url)) });
assert(bench.list().length > 0);
await bench.close();
`
);
execFileSync(process.execPath, ['cold.mjs'], { cwd: nativeRoot, stdio: 'inherit' });
passed('cold native import/list loads no runtime tooling or other family');

await writeFile(
	join(nativeRoot, 'runtime.mjs'),
	`import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createSpecimenBench, diffObservations, formatPointer, normalizeDom, parsePointer, CAPTURE_VERSION, NORMALIZATION_VERSION } from '@lushly-dev/specimen';
import * as root from '@lushly-dev/specimen';
import * as types from '@lushly-dev/specimen/types';
import { contextSchema, captureRequestSchema, compareRunSchema, observationSchema, buildOutputSchema } from '@lushly-dev/specimen/schema';
import * as schema from '@lushly-dev/specimen/schema';
import * as evidence from '@lushly-dev/specimen/evidence';
assert.deepEqual(Object.keys(root).sort(), ['BUILTIN_DEFAULTS_UPSTREAM_PREFIX', 'CANONICAL_DEFAULT_PATTERNS', 'CAPTURE_LABELS_FILE', 'CAPTURE_SETS_DIR', 'CAPTURE_VERSION', 'CARDS_DIR', 'CARDS_PAGE_FILE', 'CARD_ID_LENGTH', 'CARD_ID_PATTERN', 'COMPARE_DATA_FILE', 'COMPARE_PAGE_FILE', 'CROCKFORD_BASE32', 'DECISIONS_DIR', 'DECISION_ID_LENGTH', 'DECISION_ID_PATTERN', 'DEFAULT_CALIBRATION_COUNT', 'DEFAULT_NOTE_LIST_LIMIT', 'DEFAULT_PANEL_SIZE', 'DEFAULT_PATTERNS_LIBRARY', 'DEFAULT_PATTERNS_SEMVER', 'DEFAULT_PATTERNS_VERSION', 'DEFAULT_PATTERN_LIBRARY', 'DEFAULT_PIN', 'DEFAULT_STORY_FILES', 'DEFAULT_THEME_THRESHOLD', 'DEFAULT_WALK_MAX_ACTIONS', 'DEFAULT_WALK_TIMEOUT_MS', 'DiscoveryError', 'EVIDENCE_DIR', 'INTERACTIVE_ROLES', 'JOBS_COVERAGE_OBLIGATIONS', 'LABEL_PATTERN', 'MAX_CALIBRATION_COUNT', 'MAX_NOTE_ASSIGNEE_LENGTH', 'MAX_NOTE_FILE_BYTES', 'MAX_NOTE_LIST_LIMIT', 'MAX_NOTE_REASON_LENGTH', 'MAX_NOTE_RESOLVE_IDS', 'MAX_NOTE_TEXT_LENGTH', 'MAX_PANEL_SIZE', 'MAX_POINTER_TEXT_LENGTH', 'MAX_POINT_CHILDREN', 'MAX_POINT_SIBLINGS', 'MAX_POINT_TEXT_LENGTH', 'MAX_WALK_ACTIONS', 'MODALITY_TOOL_POLICIES', 'MODALITY_VALUES', 'NORMALIZATION_VERSION', 'NOTES_DIR', 'NOTE_ID_LENGTH', 'NOTE_ID_PATTERN', 'NOTE_OUTCOMES', 'OBSERVE_CAUSATION_NOTE', 'PANEL_CALIBRATIONS_DIR', 'PANEL_RUNS_DIR', 'PATTERNS_OBLIGATIONS', 'POINTER_INVALID', 'POINTS_DIR', 'POINT_ID_LENGTH', 'POINT_ID_PATTERN', 'POINT_SOURCE_DIGEST_LENGTH', 'PointerError', 'RELEASES_DIR', 'RELEASE_ID_PATTERN', 'REVIEW_PAGE_FILE', 'RUN_ID_LENGTH', 'RUN_ID_PATTERN', 'SAMPLE_ID_LENGTH', 'SAMPLE_ID_PATTERN', 'SET_ID_PATTERN', 'SPECIMENS_DIR', 'SPECIMEN_DATA_DIR', 'THEME_TAGS', 'TOTAL_TRIPWIRE', 'UNIVERSAL_FORBIDDEN_TOOLS', 'UNREACHED_PREFIX', 'UNSUPPORTED_ANNOTATIONS', 'WALKS_DIR', 'WALK_ID_LENGTH', 'WALK_ID_PATTERN', 'WalkLimitError', 'assertWalkTargetAllowed', 'briefComponents', 'buildDefaultPatternsPackFiles', 'buildJobCaptureItems', 'buildJobCaptures', 'buildNoteSubjectFromPoint', 'buildPoint', 'buildSizeDeltas', 'buildWalkPrompt', 'canonicalJson', 'captureContentHash', 'captureLabelsPath', 'captureSetsDir', 'cardFilePath', 'cardNotFoundError', 'cardsDir', 'checkDecisions', 'checkImplementationContexts', 'checkPage', 'climbElement', 'climbObservation', 'climbSelection', 'compareWalkReportsBlind', 'composeTokenMaps', 'computeCardDigest', 'computeCauseHash', 'computeChangedFingerprint', 'computeChangedItemId', 'computeCheckItemId', 'computeInsufficientItemId', 'computeJobCoverage', 'computeMembersHash', 'computePatternCoverage', 'computePatternStatementDigests', 'computeSetId', 'computeSingleStatementDigest', 'computeSourceDigests', 'computeWalkPath', 'createModalityToolbox', 'createNoteRecord', 'createSpecimenBench', 'decisionFilePath', 'decisionRelativePath', 'decisionsDir', 'declaredThemes', 'defineGuideSource', 'defineJobSource', 'definePlugin', 'deterministicKeepWaiverCardId', 'diffCaptures', 'diffObservations', 'diffRecordedDigests', 'digestPatternText', 'discardDecision', 'domAccessibleNameOf', 'domClimbNode', 'domRoleOf', 'effectiveGateContext', 'elementRef', 'enforceModalityTools', 'entryKind', 'evaluateNoteResolution', 'evaluatePointStaleness', 'evidenceRelativeDir', 'evidenceRootDir', 'evidenceSetDir', 'extractCardUpstreamDigests', 'filterAndPaginateListEntries', 'finalizeCheckpointsRun', 'finalizeJobRun', 'finiteValues', 'formatBuildSizeDeltas', 'formatPointContext', 'formatPointer', 'gateEventDeclarations', 'generateCardId', 'generateDecisionId', 'generateNoteId', 'generatePointId', 'generateRunId', 'generateSampleId', 'generateWalkId', 'getDecision', 'getDefaultPatternsDir', 'getDefaultPatternsPackDir', 'hasBundledDefaultsPack', 'isBuiltinDefaultPatternSource', 'isCaptureRef', 'isDescendantOf', 'isMeaningfulNode', 'isObservationUnchanged', 'isValidClockPin', 'isValidElementRef', 'isValidLabel', 'listDecisions', 'listDesignCards', 'listEntriesOf', 'listNotes', 'loadDefaultPatterns', 'matchesListKind', 'matchesPatternRef', 'matchesReviewIdFilter', 'matchesSubjectGlob', 'nearestComponentTag', 'nearestSpecimenIds', 'nodeAccessible', 'normalizeDom', 'normalizePointContextInput', 'normalizeSpecifier', 'noteError', 'observationClimbTree', 'panelCalibrationFilePath', 'panelCalibrationsDir', 'panelRunFilePath', 'panelRunsDir', 'parentOrHost', 'parseJobScenarioWithSources', 'parsePatternFilter', 'parsePointer', 'parseWalkEnding', 'patternContentDigest', 'pointError', 'readA11yFromSet', 'readAllCards', 'readAllDecisions', 'readAllNoteFiles', 'readAllPanelRuns', 'readAllReleases', 'readCaptureSetManifest', 'readCardRecord', 'readComparePageData', 'readDecisionEvidenceManifest', 'readDecisionRecord', 'readJobCoverageFromSet', 'readManifest', 'readNoteFile', 'readObservationFromSet', 'readPointFile', 'readReleaseManifest', 'readReviewPageData', 'readSetCapture', 'readWalkRecord', 'recordDecision', 'recordDesignRelease', 'releaseFilePath', 'releaseRelativePath', 'releasesDir', 'renderCardsPageHtml', 'renderComparePageHtml', 'renderReviewPageHtml', 'reopenNote', 'requireNoteReason', 'requireNoteText', 'resolveCaptureSetId', 'resolveDefaultsVersion', 'resolveElementRef', 'resolveJobCapturePlan', 'resolveNotes', 'resolvePatternTarget', 'resolvePinnedBaseline', 'resolvePointMove', 'resolveReviewItemFromSets', 'resolveUpstreamPattern', 'restoreDecision', 'runCaptureSet', 'runCompare', 'runDesignObserve', 'runDesignStates', 'runPanelCalibrate', 'runPanelReview', 'runPanelWalk', 'runPatternCompare', 'runPatternFork', 'runPatternMerge', 'runReview', 'selectCaptureEntries', 'selectCompareEntries', 'serveSpecimens', 'slugifyStepDescription', 'specimenDataDir', 'specimenNotFoundError', 'summarizeCaptureAxe', 'synthesizeGateCases', 'themeAvailabilityReason', 'updateCaptureSetLabel', 'validateJobEntries', 'walksDir', 'withJobValidation', 'withNoteLock', 'writeCaptureSet', 'writeCardRecord', 'writeDecisionEvidence', 'writeNoteFile', 'writePointFile', 'writeWalkRecord']);
assert.deepEqual(Object.keys(types).sort(), ['CAPTURE_VERSION', 'NORMALIZATION_VERSION']);
assert.deepEqual(Object.keys(schema).sort(), ['BRIEF_DEFAULT_BYTES', 'a11yRequestSchema', 'a11yRunSchema', 'approvalStatusSchema', 'baselineRequestSchema', 'briefComponentSchema', 'briefRequestSchema', 'briefResultSchema', 'buildOutputSchema', 'captureFilterSchema', 'captureRefSchema', 'captureRequestSchema', 'captureSetRequestSchema', 'captureSetRunSchema', 'cardEffectSchema', 'cardOwnerSchema', 'cardPatternActionSchema', 'cardRiskSchema', 'cardScopeSchema', 'cardSeveritySchema', 'cardStatusSchema', 'cardTriggerSchema', 'cardUnmeasuredEntrySchema', 'cardVisualSchema', 'cardWhySchema', 'checkpointsRequestSchema', 'checkpointsRunSchema', 'compareRequestSchema', 'compareRunSchema', 'componentSchemaSchema', 'contextSchema', 'contractRequestSchema', 'contractRunSchema', 'copyOriginSchema', 'copySourceRecordSchema', 'coverageRequestSchema', 'coverageRunSchema', 'decisionActorSchema', 'decisionAnswerEntrySchema', 'decisionCheckRequestSchema', 'decisionCheckResultSchema', 'decisionDiscardExportSchema', 'decisionDiscardRequestSchema', 'decisionDiscardResultSchema', 'decisionGetRequestSchema', 'decisionGetResultSchema', 'decisionListRequestSchema', 'decisionListResultSchema', 'decisionRecordRequestSchema', 'decisionRecordResultSchema', 'decisionRecordSingleResultSchema', 'decisionRestoreRequestSchema', 'decisionRestoreResultSchema', 'decisionSubjectsSchema', 'designCardListRequestSchema', 'designCardListResultSchema', 'designCardRecordSchema', 'designCardSummarySchema', 'designObserveMetricsSchema', 'designObserveMetricsSummarySchema', 'designObserveRequestSchema', 'designObserveResultSchema', 'designObserveStatusSchema', 'designReleaseManifestSchema', 'designReleaseRequestSchema', 'designReleaseResultSchema', 'designStateEntrySchema', 'designStatesRequestSchema', 'designStatesResultSchema', 'gateFailureSchema', 'gateOutcomeSchema', 'gateRunSchema', 'inspectRequestSchema', 'inspectResultSchema', 'jobCapturePointSchema', 'jobCaptureSelectionSchema', 'jobConfigSchema', 'jobCreateRequestSchema', 'jobCreateResultSchema', 'jobPinSchema', 'jobRunRequestSchema', 'jobRunSchema', 'matrixRequestSchema', 'matrixRunSchema', 'meantToFixSchema', 'migrateRequestSchema', 'migrationReportSchema', 'modalitySchema', 'noteAddRequestSchema', 'noteCheckRequestSchema', 'noteCheckResultSchema', 'noteEvidenceSchema', 'noteHistoryEntrySchema', 'noteListRequestSchema', 'noteListResultSchema', 'noteListStateSchema', 'noteMoveRequestSchema', 'noteOutcomeSchema', 'noteReopenRequestSchema', 'noteResolutionSchema', 'noteResolveRequestSchema', 'noteResolveResultSchema', 'noteResultSchema', 'noteSchema', 'noteStateSchema', 'noteSubjectSchema', 'observationSchema', 'packCheckRequestSchema', 'packCheckRunSchema', 'packExportRequestSchema', 'packExportRunSchema', 'packFingerprintCheckRunSchema', 'packRequestSchema', 'packRunSchema', 'pageCheckRequestSchema', 'pageCheckResultSchema', 'panelCalibrateEvidenceSchema', 'panelCalibrateItemSchema', 'panelCalibrateJudgementSchema', 'panelCalibrateRecordRequestSchema', 'panelCalibrateRequestSchema', 'panelCalibrateResultSchema', 'panelCalibrateSampleRequestSchema', 'panelConfigSchema', 'panelReviewBudgetSchema', 'panelReviewCapturesSchema', 'panelReviewEscalatedItemSchema', 'panelReviewOverlapSchema', 'panelReviewProvisionalItemSchema', 'panelReviewRequestSchema', 'panelReviewResultSchema', 'panelReviewRunRequestSchema', 'panelReviewRunResultSchema', 'panelReviewWithdrawRequestSchema', 'panelReviewWithdrawResultSchema', 'panelWalkRecordSchema', 'panelWalkRequestSchema', 'panelWalkResultSchema', 'patternBatchRefreshResultSchema', 'patternCompareBulkResultSchema', 'patternCompareRequestSchema', 'patternCompareResultSchema', 'patternCompareSingleResultSchema', 'patternCompareStatementSchema', 'patternCompareStatusSchema', 'patternCoverageSchema', 'patternForkRequestSchema', 'patternForkResultSchema', 'patternMergeRequestSchema', 'patternMergeResolutionSchema', 'patternMergeResultSchema', 'patternSaveModeProblems', 'patternSaveOutputSchema', 'patternSaveRequestSchema', 'patternSaveResultSchema', 'patternStatementSectionSchema', 'personaDefinitionSchema', 'pointCheckRequestSchema', 'pointCheckResultSchema', 'pointContextInputSchema', 'pointMoveDirectionSchema', 'pointMoveRequestSchema', 'pointRequestSchema', 'pointResultSchema', 'pointSchema', 'profileRequestSchema', 'profileRunSchema', 'refusalScopeSchema', 'reviewBlockingItemSchema', 'reviewOpenItemSchema', 'reviewRequestSchema', 'reviewResultSchema', 'runRequestSchema', 'storyRunSchema', 'strippedItemSchema', 'suggestRequestSchema', 'suggestRunSchema', 'suiteRequestSchema', 'suiteRunSchema', 'targetSchema', 'themeSupportSchema', 'themesRequestSchema', 'themesRunSchema', 'unmeasuredEntrySchema', 'walkFindingSchema', 'walkJournalEntrySchema', 'walkPairwiseComparisonSchema', 'walkPathMetricsSchema', 'walkUnmeasuredEntrySchema']);
assert.deepEqual(Object.keys(evidence).sort(), ['claim', 'person', 'script']);
const pack = await import('@lushly-dev/specimen/pack');
assert.equal(pack.PACK_FORMAT_VERSION, 2);
const packRoot = fileURLToPath(new URL('./fixtures/pack/', import.meta.url));
for (const form of ['committed', 'exported'])
	assert.deepEqual(pack.checkPack(await pack.readPackFiles(packRoot + form), { form }).problems, []);
const { default: componentSchema } = await import('@lushly-dev/specimen/pack/component.schema.json', { with: { type: 'json' } });
assert.deepEqual(componentSchema, pack.packJsonSchemas().component);
const { default: patternSchema } = await import('@lushly-dev/specimen/pack/pattern.schema.json', { with: { type: 'json' } });
assert.deepEqual(patternSchema, pack.packJsonSchemas().pattern);
const { default: copySchema } = await import('@lushly-dev/specimen/pack/copy.schema.json', { with: { type: 'json' } });
assert.deepEqual(copySchema, pack.packJsonSchemas().copy);
assert.equal(pack.packComponentSchema.safeParse({ format: 0 }).success, false);
assert.equal(evidence.claim({}, 'default', 'an-expectation'), undefined);
// Outside Specimen, \`script\` only assigns and \`person\` only acts.
const scripted = {};
await evidence.script(scripted, 'value', 'b');
assert.equal(scripted.value, 'b');
let acted = 0;
await evidence.person(scripted, 'value', () => { acted += 1; });
assert.equal(acted, 1);
const { setCustomElementsManifest } = await import('@lushly-dev/specimen/preview');
setCustomElementsManifest({ modules: [] });
assert.equal(CAPTURE_VERSION, '0.10');
assert.equal(NORMALIZATION_VERSION, '0.2');
assert.equal(typeof normalizeDom('<div> hello </div>'), 'string');
assert.equal(parsePointer(formatPointer({ specimen: 'example', ref: 'root/div:1' })).specimen, 'example');
assert(captureRequestSchema.safeParse({ id: 'primary' }).success);
assert(!captureRequestSchema.safeParse({ id: '' }).success);
assert(!contextSchema.safeParse({}).success);
try {
	await import('@lushly-dev/specimen-afd');
	assert.fail('integration unexpectedly installed');
} catch (error) {
	assert.equal(error.code, 'ERR_MODULE_NOT_FOUND');
	assert.match(error.message, /@lushly-dev\\/specimen-afd/);
}
for (const runtimeIsolation of ['in-process', 'process']) {
	const bench = await createSpecimenBench({ root: fileURLToPath(new URL('./fixtures/', import.meta.url)), runtimeIsolation });
	try {
		const entries = bench.list();
		assert(entries.length > 0);
		const first = entries[0];
		// The first render starts the browser, which the Intel macOS runner has taken past the
		// 10-second default (#4297); this check is of the packages, not their speed.
		const started = performance.now();
		const capture = await bench.render({ id: first.id, timeoutMs: 60_000 });
		console.log(runtimeIsolation + ': first render in ' + Math.round(performance.now() - started) + ' ms');
		assert(observationSchema.safeParse(capture).success);
		const reused = await bench.render({ id: first.id });
		assert(observationSchema.safeParse(reused).success);
		assert.equal(diffObservations(capture, reused, { requireVisual: true }).status, 'insufficient-evidence');
		const compared = await bench.compare({ ids: ['baseline', 'padded'] });
		assert(compareRunSchema.safeParse(compared).success);
		assert.deepEqual(compared.captures.map((item) => [item.id, item.status]), [['baseline', 'captured'], ['padded', 'captured']]);
		// The static build needs Vite, an optional peer this project did not install.
		await assert.rejects(bench.build(fileURLToPath(new URL('./site-' + runtimeIsolation, import.meta.url))), (error) => {
			assert.equal(error.code, 'OPTIONAL_PEER_MISSING');
			assert.match(error.message, /static build needs vite, an optional peer dependency/);
			assert.match(error.suggestion, /npm install --save-dev "vite@/);
			return true;
		});
	} finally {
		await bench.close();
	}
	assert.throws(() => bench.list(), /closed/);
}
`
);
execFileSync(process.execPath, ['runtime.mjs'], { cwd: nativeRoot, stdio: 'inherit' });
passed(
	'native exports, schemas, in-process and process-worker render/reuse/close with no optional peer; build names Vite to install'
);

// Without optional dependencies there is no host: rendering names the package to install.
const { root: hostlessRoot } = await install(
	'native-without-host',
	{ '@lushly-dev/specimen': file('@lushly-dev/specimen'), ...zod },
	{ optional: false }
);
await cp(fixtures, join(hostlessRoot, 'fixtures'), { recursive: true });
await writeFile(
	join(hostlessRoot, 'hostless.mjs'),
	`import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createSpecimenBench } from '@lushly-dev/specimen';
const bench = await createSpecimenBench({ root: fileURLToPath(new URL('./fixtures/', import.meta.url)) });
try {
	await assert.rejects(bench.render({ id: bench.list()[0].id }), /${hostPackage.replace('/', '\\/')} is not installed; reinstall without omitting optional dependencies/);
} finally {
	await bench.close();
}
`
);
execFileSync(process.execPath, ['hostless.mjs'], { cwd: hostlessRoot, stdio: 'inherit' });
passed('without optional dependencies, rendering fails naming the host package to install');

// A retained story, where no Storybook is installed: without the test helpers, its bundle fails
// naming the optional peers to install.
assert(!installed.some((name) => /^(?:@storybook\+|storybook@)/.test(name)), installed.join('\n'));
await mkdir(join(nativeRoot, 'retained'));
await writeFile(
	join(nativeRoot, 'retained/specimen.config.json'),
	JSON.stringify({ stories: ['*.stories.ts'] })
);
await writeFile(
	join(nativeRoot, 'retained/press.stories.ts'),
	`import { expect, fn, userEvent, waitFor, within } from '@lushly-dev/specimen/test';
import type { Meta, StoryObj } from '@lushly-dev/specimen/types';
type Args = { onPress?: () => void };
const meta: Meta<Args> = {
	title: 'Consumer/Press',
	render: ({ onPress }) => {
		const button = document.createElement('button');
		button.textContent = 'Press';
		if (onPress) button.addEventListener('click', onPress);
		return button;
	},
};
export default meta;
export const Presses: StoryObj<Args> = {
	args: { onPress: fn() },
	play: async ({ args, canvasElement }) => {
		const button = within(canvasElement).getByRole('button');
		await userEvent.click(button);
		await waitFor(() => expect(args.onPress).toHaveBeenCalledOnce());
		await expect(button).toHaveTextContent('Press');
	},
};
export const Fails: StoryObj<Args> = {
	play: async ({ canvasElement }) => {
		await expect(canvasElement).toHaveTextContent('Absent');
	},
};
`
);
await writeFile(
	join(nativeRoot, 'helperless.mjs'),
	`import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createSpecimenBench } from '@lushly-dev/specimen';
const bench = await createSpecimenBench({ root: fileURLToPath(new URL('./retained/', import.meta.url)) });
try {
	await assert.rejects(bench.render({ id: 'consumer-press--presses' }), (error) => {
		assert.equal(error.code, 'OPTIONAL_PEER_MISSING', error.message);
		assert.match(error.message, /^@lushly-dev\\/specimen\\/test needs \\S+, an optional peer dependency/);
		assert.match(error.suggestion, /npm install --save-dev .*"@vitest\\/expect@/);
		return true;
	});
	// A run keeps only the message in its outcome, so the message carries the install command too.
	const run = await bench.run({ id: 'consumer-press--presses' });
	assert.equal(run.outcome.status, 'failed');
	assert.match(run.outcome.failures[0].message, /needs \\S+, an optional peer dependency .* Install what it needs with \`npm install --save-dev /);
} finally {
	await bench.close();
}
`
);
execFileSync(process.execPath, ['helperless.mjs'], { cwd: nativeRoot, stdio: 'inherit' });
passed(
	'without the test helpers, a story on @lushly-dev/specimen/test fails naming the peers to install'
);
passed('requested-but-unavailable integration fails with ERR_MODULE_NOT_FOUND naming the package');

const typeSource = await readFile(join(repository, 'foundations/specimen/src/types.ts'), 'utf8');
const publicTypes = [...typeSource.matchAll(/export (?:interface|type) (\w+)/g)].map(
	(match) => match[1]
);
assert(publicTypes.length >= 19, `expected the 19 public data types, saw ${publicTypes.length}`);
// Specimen's own types need no optional peer; `@lushly-dev/specimen/test`'s are checked below.
const nativeConsumer = (helpers) => `import * as Native from '@lushly-dev/specimen';
import type * as Contracts from '@lushly-dev/specimen/types';
import * as Schema from '@lushly-dev/specimen/schema';
${helpers ? "import { expect as check } from '@lushly-dev/specimen/test';" : ''}
const meta: Contracts.Meta<{ label: string }> = { title: 'Typed', render: ({ label }) => label };
export const typed: Contracts.StoryObj<{ label: string }> = {
	args: { label: 'A' },
	play: async ({ args, canvasElement }) => {
		${helpers ? 'await check(canvasElement).toHaveTextContent(args.label);' : 'void [args.label, canvasElement];'}
	},
};
// @ts-expect-error A retained play's context has no \`mount\`.
export const noMount: Contracts.StoryObj = { play: async ({ mount }) => void mount };
export const fromMeta: Contracts.StoryObj<typeof meta> = { args: { label: 'B' } };
export type RootCoverage = [${publicTypes.map((name) => `Native.${name}`).join(', ')}];
export type TypeCoverage = [${publicTypes.map((name) => `Contracts.${name}`).join(', ')}];
export type Bench = Native.SpecimenBench;
export const schemas = [Schema.contextSchema, Schema.captureRequestSchema, Schema.observationSchema, Schema.buildOutputSchema];
export const api = [Native.createSpecimenBench, Native.diffObservations, Native.normalizeDom, Native.CAPTURE_VERSION, Native.NORMALIZATION_VERSION];
// @ts-expect-error AFD commands moved to the separate integration
Native.createSpecimenCommands;
`;
await writeFile(join(nativeRoot, 'consumer.ts'), nativeConsumer(false));
typecheck(nativeRoot);
passed(
	`native declarations compile without AFD or an optional peer for ${publicTypes.length} public types and all exports`
);

// With the optional peers: the static build, and retained stories on Specimen's helpers.
const { root: peersRoot } = await install('native-with-optional-peers', {
	'@lushly-dev/specimen': file('@lushly-dev/specimen'),
	...zod,
	...optionalPeers,
});
const peersInstalled = await readdir(join(peersRoot, 'node_modules/.pnpm'));
assert(!peersInstalled.some((name) => forbiddenFamilies.test(name)), peersInstalled.join('\n'));
assert(
	!peersInstalled.some((name) => /^(?:@storybook\+|storybook@)/.test(name)),
	peersInstalled.join('\n')
);
await cp(fixtures, join(peersRoot, 'fixtures'), { recursive: true });
await cp(join(nativeRoot, 'retained'), join(peersRoot, 'retained'), { recursive: true });
await writeFile(
	join(peersRoot, 'build.mjs'),
	`import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createSpecimenBench } from '@lushly-dev/specimen';
import { buildOutputSchema } from '@lushly-dev/specimen/schema';
for (const runtimeIsolation of ['in-process', 'process']) {
	const bench = await createSpecimenBench({ root: fileURLToPath(new URL('./fixtures/', import.meta.url)), runtimeIsolation });
	try {
		const built = await bench.build(fileURLToPath(new URL('./site-' + runtimeIsolation, import.meta.url)));
		assert(buildOutputSchema.safeParse(built).success);
	} finally {
		await bench.close();
	}
}
`
);
execFileSync(process.execPath, ['build.mjs'], { cwd: peersRoot, stdio: 'inherit' });
passed('with Vite installed, the in-process and process-worker static builds succeed');
await writeFile(
	join(peersRoot, 'retained.mjs'),
	`import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { readFile } from 'node:fs/promises';
import { createSpecimenBench } from '@lushly-dev/specimen';
import * as test from '@lushly-dev/specimen/test';
assert.deepEqual(Object.keys(test).sort(), ['expect', 'fn', 'spyOn', 'userEvent', 'waitFor', 'within']);
const bench = await createSpecimenBench({ root: fileURLToPath(new URL('./retained/', import.meta.url)) });
try {
	const status = async (id) => (await bench.run({ id })).outcome.status;
	assert.equal(await status('consumer-press--presses'), 'passed');
	assert.equal(await status('consumer-press--fails'), 'failed');
	const out = fileURLToPath(new URL('./retained-site', import.meta.url));
	await bench.build(out);
	const report = JSON.parse(await readFile(out + '/specimen-build.json', 'utf8'));
	assert.equal(report.reported.incumbent, 0);
	assert(report.categories.interaction.bytes > 200000, 'the helpers count as interaction support');
	assert(report.reported.consumer < 5000, 'nothing they bring counts as the consumer');
} finally {
	await bench.close();
}
`
);
execFileSync(process.execPath, ['retained.mjs'], { cwd: peersRoot, stdio: 'inherit' });
passed('a retained story runs on Specimen’s helpers and types with no Storybook installed');
await writeFile(join(peersRoot, 'consumer.ts'), nativeConsumer(true));
typecheck(peersRoot);
passed('with the test helpers installed, @lushly-dev/specimen/test’s declarations compile');

// Integration and endpoint present. Unpublished local units are wired through overrides.
const { root: fullRoot } = await install(
	'integration-present',
	{ ...Object.fromEntries(Object.keys(packs).map((name) => [name, file(name)])), ...zod },
	{ overrides: true }
);
await cp(fixtures, join(fullRoot, 'fixtures'), { recursive: true });
await writeFile(
	join(fullRoot, 'runtime.mjs'),
	`import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createSpecimenBench } from '@lushly-dev/specimen';
import * as integration from '@lushly-dev/specimen-afd';
import * as endpoint from '@lushly-dev/specimen-cli';
const { createSpecimenCommands, executeSpecimenCommand, executeSpecimenDiff } = integration;
assert.deepEqual(Object.keys(integration).sort(), ['SPECIMEN_CHANGE_AUTHOR_CONTEXT_KEY', 'SPECIMEN_RELAY_CONTEXT_KEY', 'a11yRunSchema', 'buildOutputSchema', 'captureRefSchema', 'captureSetRequestSchema', 'captureSetRunSchema', 'compareRequestSchema', 'compareRunSchema', 'contextSchema', 'contractRunSchema', 'coverageRunSchema', 'createSpecimenCommands', 'createSpecimenDirectRegistry', 'decisionCheckRequestSchema', 'decisionCheckResultSchema', 'decisionDiscardExportSchema', 'decisionDiscardRequestSchema', 'decisionDiscardResultSchema', 'decisionGetRequestSchema', 'decisionGetResultSchema', 'decisionListRequestSchema', 'decisionListResultSchema', 'decisionRecordRequestSchema', 'decisionRecordResultSchema', 'decisionRestoreRequestSchema', 'decisionRestoreResultSchema', 'designCardListRequestSchema', 'designCardListResultSchema', 'designObserveRequestSchema', 'designObserveResultSchema', 'designReleaseRequestSchema', 'designReleaseResultSchema', 'executeSpecimenBrief', 'executeSpecimenCommand', 'executeSpecimenDiff', 'executeSpecimenPageCheck', 'gateRunSchema', 'inspectResultSchema', 'jobCreateRequestSchema', 'jobCreateResultSchema', 'jobRunRequestSchema', 'jobRunSchema', 'markSpecimenChangeAuthor', 'markSpecimenRelayConfirmed', 'matrixRunSchema', 'noteCheckResultSchema', 'noteListResultSchema', 'noteResolveResultSchema', 'noteResultSchema', 'noteSchema', 'observationSchema', 'pointCheckResultSchema', 'pointResultSchema', 'pointSchema', 'profileRunSchema', 'reviewRequestSchema', 'reviewResultSchema', 'storyRunSchema', 'suggestRunSchema', 'suiteRunSchema', 'themesRunSchema']);
assert.deepEqual(Object.keys(endpoint), ['runCli']);
const root = fileURLToPath(new URL('./fixtures/', import.meta.url));
const bench = await createSpecimenBench({ root });
try {
	const commands = createSpecimenCommands(bench);
	assert.deepEqual(commands.map((command) => command.name).sort(), ['decision-check', 'decision-discard', 'decision-get', 'decision-list', 'decision-record', 'decision-restore', 'design-card-list', 'design-observe', 'design-release', 'design-states', 'panel-calibrate', 'panel-review', 'panel-walk', 'specimen-a11y', 'specimen-baseline', 'specimen-brief', 'specimen-build', 'specimen-capture', 'specimen-compare', 'specimen-contract', 'specimen-coverage', 'specimen-diff', 'specimen-inspect', 'specimen-job-create', 'specimen-job-run', 'specimen-list', 'specimen-matrix', 'specimen-migrate', 'specimen-note-add', 'specimen-note-check', 'specimen-note-list', 'specimen-note-move', 'specimen-note-reopen', 'specimen-note-resolve', 'specimen-pack', 'specimen-pack-check', 'specimen-pack-export', 'specimen-page-check', 'specimen-pattern-compare', 'specimen-pattern-fork', 'specimen-pattern-merge', 'specimen-pattern-save', 'specimen-point', 'specimen-point-check', 'specimen-point-move', 'specimen-profile', 'specimen-render', 'specimen-review', 'specimen-run', 'specimen-suggest', 'specimen-themes', 'specimen-validate']);
	assert.equal((await executeSpecimenCommand(bench, 'specimen-list', {})).success, true);
	assert.equal((await executeSpecimenCommand(bench, 'specimen-unknown', {})).success, false);
	// The CLI depends on Vite, which this install reaches through the CLI, so the build runs.
	const build = await executeSpecimenCommand(bench, 'specimen-build', { outDir: fileURLToPath(new URL('./site', import.meta.url)) });
	assert.equal(build.success, true, JSON.stringify(build.error));
	assert.equal((await executeSpecimenDiff({ left: {}, right: {} })).error.code, 'VALIDATION_ERROR');
	const output = [];
	assert.equal(await endpoint.runCli(['list', '--root', root], { stdout: (text) => output.push(text), stderr: () => {} }), 0);
	assert.equal(output.length, 1);
	assert(JSON.parse(output[0]).success);
} finally {
	await bench.close();
}
`
);
execFileSync(process.execPath, ['runtime.mjs'], { cwd: fullRoot, stdio: 'inherit' });
passed(
	'integration present: command definitions, execution, invalid input, unknown command and a build on the CLI’s Vite'
);
await writeFile(
	join(fullRoot, 'consumer.ts'),
	`import { buildOutputSchema, contextSchema, createSpecimenCommands, executeSpecimenBrief, executeSpecimenCommand, executeSpecimenDiff, executeSpecimenPageCheck, observationSchema, type SpecimenCommandBench } from '@lushly-dev/specimen-afd';
import { type CliIO, runCli } from '@lushly-dev/specimen-cli';
export const api = [createSpecimenCommands, executeSpecimenBrief, executeSpecimenCommand, executeSpecimenDiff, executeSpecimenPageCheck, observationSchema, contextSchema, buildOutputSchema, runCli];
export type Types = [SpecimenCommandBench, CliIO];
`
);
typecheck(fullRoot);
passed('integration and endpoint declarations compile for every export');

const binary = join(fullRoot, 'node_modules/.bin/specimen');
for (const [args, status, code] of [
	[['list', '--root', join(fullRoot, 'fixtures')], 0, undefined],
	[
		['brief', 'field', '--packs', join(repository, 'foundations/specimen/fixtures/pack/exported')],
		0,
	],
	[['brief', 'field'], 1, 'PACK_NOT_FOUND'],
	[['page-check', 'missing.stories.ts'], 1, 'NOT_FOUND'],
	[['wat'], 1, 'SPECIMEN_CLI_ERROR'],
	[['diff', 'missing.json', 'other.json'], 1, 'SPECIMEN_CLI_ERROR'],
]) {
	const result = spawnTool(binary, args, { cwd: fullRoot, encoding: 'utf8' });
	assert.equal(result.status, status, result.stderr);
	const lines = result.stdout.trim().split('\n');
	assert.equal(lines.length, 1);
	const value = JSON.parse(lines[0]);
	assert.equal(value.success, status === 0);
	if (code) assert.equal(value.error.code, code);
}
passed('specimen binary: one stdout JSON value, exit 0 on success and 1 on failure');

// The CLI installed on its own, as a tool, builds a project with no Vite: it brings its own.
const { root: toolRoot } = await install(
	'cli-alone',
	{ '@lushly-dev/specimen-cli': file('@lushly-dev/specimen-cli') },
	{ overrides: true }
);
const toolBuild = spawnTool(
	join(toolRoot, 'node_modules/.bin/specimen'),
	['build', join(consumers, 'cli-alone-site'), '--root', join(nativeRoot, 'fixtures')],
	{ cwd: nativeRoot, encoding: 'utf8' }
);
assert.equal(toolBuild.status, 0, `${toolBuild.stdout}${toolBuild.stderr}`);
assert(JSON.parse(toolBuild.stdout.trim()).success);
// The project has no test helpers, so a story on them is a CommandResult naming what to install.
const toolRender = spawnTool(
	join(toolRoot, 'node_modules/.bin/specimen'),
	['render', 'consumer-press--presses', '--root', join(nativeRoot, 'retained')],
	{ cwd: nativeRoot, encoding: 'utf8' }
);
assert.equal(toolRender.status, 1, `${toolRender.stdout}${toolRender.stderr}`);
const rendered = JSON.parse(toolRender.stdout.trim());
assert.equal(rendered.error.code, 'OPTIONAL_PEER_MISSING', rendered.error.message);
assert.match(rendered.error.suggestion, /npm install --save-dev .*"@vitest\/expect@/);
passed(
	'the CLI installed apart from the project builds it on its own Vite, and a story without the helpers names them'
);

// Missing and incompatible peers fail at the strict installation boundary.
const missing = await install(
	'integration-peers-missing',
	{ '@lushly-dev/specimen-afd': file('@lushly-dev/specimen-afd') },
	{ expected: false }
);
assert.match(missing.log, /ERR_PNPM_PEER_DEP_ISSUES/);
const wantedBy = `@lushly-dev/specimen-afd@${integration.version}`;
for (const peer of [
	'@lushly-dev/specimen',
	'@lushly-dev/afd-core',
	'@lushly-dev/afd-server',
	'zod',
])
	assert.ok(
		peerIssue(missing.log, 'missing', peer)?.wanted[packedPeers[peer]]?.includes(wantedBy),
		`expected missing ${peer}@${packedPeers[peer]}:\n${missing.log}`
	);
passed('integration without peers is rejected (missing peer)');

async function fake(name, packageName, version) {
	const root = join(consumers, name);
	await mkdir(root, { recursive: true });
	await writeFile(
		join(root, 'package.json'),
		JSON.stringify({ name: packageName, version, type: 'module' })
	);
	return `file:${root}`;
}
// The afd peers accept 2.5 and later and 3.x (#2885), so the incompatible afd-core is a 4.0.0.
const incompatible = {
	'@lushly-dev/specimen': '3.0.0',
	'@lushly-dev/afd-core': '4.0.0',
};
for (const [peer, fakeVersion] of Object.entries(incompatible)) {
	const version = await fake(`fake-${peer.split('/')[1]}-${fakeVersion}`, peer, fakeVersion);
	const dependencies = {
		'@lushly-dev/specimen-afd': file('@lushly-dev/specimen-afd'),
		'@lushly-dev/specimen': file('@lushly-dev/specimen'),
		'@lushly-dev/afd-core': file('@lushly-dev/afd-core'),
		'@lushly-dev/afd-server': file('@lushly-dev/afd-server'),
		...zod,
		[peer]: version,
	};
	const result = await install(`integration-incompatible-${peer.split('/')[1]}`, dependencies, {
		expected: false,
		overrides: false,
	});
	assert.match(result.log, /ERR_PNPM_PEER_DEP_ISSUES/);
	// pnpm 12 names the installed peer by its specifier, here the fake, not by its version.
	const issue = peerIssue(result.log, 'unmet', peer);
	assert.ok(
		issue?.installed === `file:../${basename(version)}` &&
			issue.wanted[packedPeers[peer]]?.includes(wantedBy),
		result.log
	);
	passed(`integration with ${peer}@${fakeVersion} is rejected (unmet peer)`);
}

const receipt = {
	sourceCommit: 'ceaa5156ae0461c2b076168ea4949535f8fcf176',
	node: process.version,
	checks,
	packages: await Promise.all(
		Object.entries(packs).map(async ([name, path]) => ({
			name,
			version: packedManifest(name).version,
			sha256: createHash('sha256')
				.update(await readFile(path))
				.digest('hex'),
		}))
	),
	publicTypes,
	limitations: [
		'Local tarballs only; no registry installation or publication authorization',
		`Only this platform's prebuilt host (${hostSuffix}); the others are checked by specimen.yml's host-packages job`,
		'Third-party dependencies served offline from the workspace node_modules/.pnpm via a loopback registry',
		'No hosted CI receipt unless run by specimen.yml',
		'No visual equivalence, axe, token, event-history or Storybook-removal claim',
	],
};
await writeFile(
	join(output, 'specimen-artifact-receipt.json'),
	`${JSON.stringify(receipt, null, 2)}\n`
);
await registry.close();
console.log(`Specimen artifact consumers passed (${checks.length} checks); receipt in ${output}`);
