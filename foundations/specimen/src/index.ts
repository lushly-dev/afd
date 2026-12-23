export { createSpecimenBench, DiscoveryError, type SpecimenBench } from './bench.js';
export { briefComponents } from './brief.js';
export {
	climbElement,
	domAccessibleNameOf,
	domClimbNode,
	domRoleOf,
	elementRef,
	isDescendantOf,
	parentOrHost,
	resolveElementRef,
} from './browser/climb-dom.js';
export {
	type BuildModule,
	type BuildSizeDelta,
	buildSizeDeltas,
	formatBuildSizeDeltas,
	TOTAL_TRIPWIRE,
} from './build-waste.js';
export {
	CARD_ID_LENGTH,
	CARD_ID_PATTERN,
	CARDS_DIR,
	RELEASE_ID_PATTERN,
	RELEASES_DIR,
} from './card-types.js';
export {
	CARDS_PAGE_FILE,
	cardFilePath,
	cardNotFoundError,
	cardsDir,
	computeCardDigest,
	deterministicKeepWaiverCardId,
	generateCardId,
	listDesignCards,
	readAllCards,
	readCardRecord,
	renderCardsPageHtml,
	writeCardRecord,
} from './cards.js';
export {
	type ClimbNode,
	type ClimbOptions,
	type ClimbResult,
	climbObservation,
	climbSelection,
	INTERACTIVE_ROLES,
	isMeaningfulNode,
	nodeAccessible,
	observationClimbTree,
} from './climb.js';
export {
	COMPARE_DATA_FILE,
	COMPARE_PAGE_FILE,
	readComparePageData,
	runCompare,
	selectCompareEntries,
} from './compare.js';
export { renderComparePageHtml } from './compare-page.js';
export {
	type ComponentCoverage,
	type CoverageEvidence,
	type CoverageLevel,
	type CoverageObligation,
	UNREACHED_PREFIX,
} from './coverage.js';
export {
	checkDecisions,
	DECISION_ID_LENGTH,
	DECISION_ID_PATTERN,
	DECISIONS_DIR,
	decisionFilePath,
	decisionRelativePath,
	decisionsDir,
	discardDecision,
	EVIDENCE_DIR,
	evidenceRelativeDir,
	evidenceRootDir,
	evidenceSetDir,
	generateDecisionId,
	getDecision,
	listDecisions,
	matchesSubjectGlob,
	readAllDecisions,
	readDecisionEvidenceManifest,
	readDecisionRecord,
	recordDecision,
	restoreDecision,
	SPECIMENS_DIR,
	writeDecisionEvidence,
} from './decisions.js';
export {
	buildDefaultPatternsPackFiles,
	getDefaultPatternsDir,
	getDefaultPatternsPackDir,
	hasBundledDefaultsPack,
	isBuiltinDefaultPatternSource,
	loadDefaultPatterns,
	patternContentDigest,
	resolveDefaultsVersion,
} from './defaults.js';
export { runDesignStates } from './design-states.js';
export {
	CANONICAL_DEFAULT_PATTERNS,
	DEFAULT_PATTERNS_LIBRARY,
	DEFAULT_PATTERNS_SEMVER,
	DEFAULT_PATTERNS_VERSION,
} from './design-types.js';
export { canonicalJson, diffObservations } from './diff.js';
export {
	defineGuideSource,
	type GuideSource,
	type GuideSourceContext,
	type GuideSourceRule,
} from './guide-source.js';
export type { SpecimenHostError } from './host.js';
export {
	computeJobCoverage,
	JOBS_COVERAGE_OBLIGATIONS,
	type JobCoverageCapture,
	readJobCoverageFromSet,
} from './job-coverage.js';
export {
	defineJobSource,
	type JobSource,
	type JobSourceContext,
	parseJobScenarioWithSources,
} from './job-source.js';
export {
	type BuildJobCaptureItemsResult,
	buildJobCaptureItems,
	buildJobCaptures,
	type CheckpointCaptureInput,
	type FinalizeCheckpointsOptions,
	type FinalizeJobRunOptions,
	finalizeCheckpointsRun,
	finalizeJobRun,
	isObservationUnchanged,
	isValidClockPin,
	readA11yFromSet,
	readObservationFromSet,
	resolveJobCapturePlan,
	resolvePinnedBaseline,
	slugifyStepDescription,
	validateJobEntries,
	withJobValidation,
} from './jobs.js';
export { finiteValues, readManifest } from './manifest.js';
export { normalizeDom } from './normalize.js';
export {
	buildNoteSubjectFromPoint,
	createNoteRecord,
	DEFAULT_NOTE_LIST_LIMIT,
	evaluateNoteResolution,
	generateNoteId,
	listNotes,
	MAX_NOTE_ASSIGNEE_LENGTH,
	MAX_NOTE_FILE_BYTES,
	MAX_NOTE_LIST_LIMIT,
	MAX_NOTE_REASON_LENGTH,
	MAX_NOTE_RESOLVE_IDS,
	MAX_NOTE_TEXT_LENGTH,
	NOTE_ID_LENGTH,
	NOTE_ID_PATTERN,
	NOTE_OUTCOMES,
	NOTES_DIR,
	type NoteResolutionStatus,
	noteError,
	readAllNoteFiles,
	readNoteFile,
	reopenNote,
	requireNoteReason,
	requireNoteText,
	resolveNotes,
	withNoteLock,
	writeNoteFile,
} from './note.js';
export { OBSERVE_CAUSATION_NOTE, runDesignObserve } from './observe.js';
export { checkPage } from './page-check.js';
export { assertWalkTargetAllowed } from './panel-browser.js';
export {
	generateSampleId,
	panelCalibrationFilePath,
	panelCalibrationsDir,
	runPanelCalibrate,
} from './panel-calibrate.js';
export {
	generateRunId,
	panelRunFilePath,
	panelRunsDir,
	readAllPanelRuns,
	runPanelReview,
} from './panel-review.js';
export {
	DEFAULT_CALIBRATION_COUNT,
	DEFAULT_PANEL_SIZE,
	MAX_CALIBRATION_COUNT,
	MAX_PANEL_SIZE,
	PANEL_CALIBRATIONS_DIR,
	PANEL_RUNS_DIR,
	RUN_ID_LENGTH,
	RUN_ID_PATTERN,
	SAMPLE_ID_LENGTH,
	SAMPLE_ID_PATTERN,
} from './panel-review-types.js';
export {
	DEFAULT_WALK_MAX_ACTIONS,
	DEFAULT_WALK_TIMEOUT_MS,
	MAX_WALK_ACTIONS,
	MODALITY_TOOL_POLICIES,
	MODALITY_VALUES,
	UNIVERSAL_FORBIDDEN_TOOLS,
	WALK_ID_LENGTH,
	WALK_ID_PATTERN,
	WALKS_DIR,
} from './panel-types.js';
export {
	buildWalkPrompt,
	compareWalkReportsBlind,
	computeWalkPath,
	createModalityToolbox,
	enforceModalityTools,
	generateWalkId,
	parseWalkEnding,
	type RunPanelWalkOptions,
	readWalkRecord,
	runPanelWalk,
	WalkLimitError,
	walksDir,
	writeWalkRecord,
} from './panel-walk.js';
export { computePatternCoverage, PATTERNS_OBLIGATIONS } from './pattern-coverage.js';
export {
	BUILTIN_DEFAULTS_UPSTREAM_PREFIX,
	computePatternStatementDigests,
	computeSingleStatementDigest,
	digestPatternText,
	extractCardUpstreamDigests,
	type ResolvedUpstreamPattern,
	resolveUpstreamPattern,
	runPatternCompare,
	runPatternFork,
	runPatternMerge,
} from './pattern-fork.js';
export {
	checkImplementationContexts,
	DEFAULT_PATTERN_LIBRARY,
	effectiveGateContext,
	filterAndPaginateListEntries,
	gateEventDeclarations,
	listEntriesOf,
	matchesListKind,
	matchesPatternRef,
	parsePatternFilter,
	type ResolvedPatternTarget,
	resolvePatternTarget,
	type SynthesizedGateCase,
	synthesizeGateCases,
} from './pattern-gates.js';
export {
	type CommandRunner,
	type ComponentSchema,
	type ComposedTokens,
	composeTokenMaps,
	definePlugin,
	type JobDriver,
	type JobDriverHost,
	type JobDriverResult,
	type JobDriverStepOutcome,
	type PropertySchema,
	type SchemaValue,
	type SpecimenPlugin,
	type ThemePreset,
	type ThemeTarget,
	type TokenMap,
} from './plugin.js';
export {
	type BuildPointInput,
	buildPoint,
	CROCKFORD_BASE32,
	computeSourceDigests,
	diffRecordedDigests,
	evaluatePointStaleness,
	formatPointContext,
	generatePointId,
	MAX_POINT_CHILDREN,
	MAX_POINT_SIBLINGS,
	MAX_POINT_TEXT_LENGTH,
	nearestComponentTag,
	normalizePointContextInput,
	POINT_ID_LENGTH,
	POINT_ID_PATTERN,
	POINT_SOURCE_DIGEST_LENGTH,
	POINTS_DIR,
	pointError,
	readPointFile,
	resolvePointMove,
	specimenNotFoundError,
	writePointFile,
} from './point.js';
export {
	DEFAULT_PIN,
	type FormatPointerInput,
	formatPointer,
	isValidElementRef,
	MAX_POINTER_TEXT_LENGTH,
	POINTER_INVALID,
	PointerError,
	type PointerPin,
	parsePointer,
	type SpecimenPointer,
} from './pointer.js';
export {
	readAllReleases,
	readReleaseManifest,
	recordDesignRelease,
	releaseFilePath,
	releaseRelativePath,
	releasesDir,
} from './releases.js';
export {
	computeCauseHash,
	computeChangedFingerprint,
	computeChangedItemId,
	computeCheckItemId,
	computeInsufficientItemId,
	computeMembersHash,
	matchesReviewIdFilter,
	REVIEW_PAGE_FILE,
	readReviewPageData,
	resolveReviewItemFromSets,
	runReview,
} from './review.js';
export { renderReviewPageHtml } from './review-page.js';
export { type ServeOptions, type SpecimenServer, serveSpecimens } from './serve.js';
export {
	CAPTURE_LABELS_FILE,
	CAPTURE_SETS_DIR,
	captureContentHash,
	captureLabelsPath,
	captureSetsDir,
	computeSetId,
	diffCaptures,
	entryKind,
	isCaptureRef,
	isValidLabel,
	LABEL_PATTERN,
	nearestSpecimenIds,
	readCaptureSetManifest,
	readSetCapture,
	resolveCaptureSetId,
	runCaptureSet,
	SET_ID_PATTERN,
	SPECIMEN_DATA_DIR,
	selectCaptureEntries,
	specimenDataDir,
	summarizeCaptureAxe,
	themeAvailabilityReason,
	updateCaptureSetLabel,
	type WriteCaptureSetItem,
	type WriteCaptureSetOptions,
	writeCaptureSet,
} from './sets.js';
export {
	DEFAULT_STORY_FILES,
	type Discovery,
	type DiscoveryProblem,
	declaredThemes,
	normalizeSpecifier,
	THEME_TAGS,
	UNSUPPORTED_ANNOTATIONS,
} from './stories.js';
export { DEFAULT_THEME_THRESHOLD } from './themes.js';
export * from './types.js';
