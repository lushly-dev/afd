# @lushly-dev/specimen API report

<!-- api-report-format: 2 -->

Generated from source by `node scripts/release/api-report.mjs --write`. Do not edit it: `pnpm check` fails on a stale
or hand-edited report, and on an API change that its own release fragments do not bump enough.

## `.`

```ts
export interface A11yExpectation {
	target: string;
	a11y: { role?: string | string[]; name?: string; nameNonEmpty?: boolean; nameContains?: string; expanded?: boolean; selected?: boolean; checked?: boolean | 'mixed'; pressed?: boolean | 'mixed'; disabled?: boolean; invalid?: boolean | 'grammar' | 'spelling'; readonly?: boolean; required?: boolean; level?: number; };
	timeoutMs?: number;
}
export interface A11yReport extends AxeOutcome {
	id: string;
	checkpoint: string;
	job?: A11yReportJob;
	failures: { category: 'render' | 'play'; message: string; }[];
}
export interface A11yReportJob {
	name: string;
	step: number;
	description?: string;
}
export interface A11yRequest {
	id?: string;
	filter?: SuiteFilter;
	set?: string;
	checkpoint?: string;
	context?: Partial<SpecimenContext>;
	timeoutMs?: number;
	workers?: number;
}
export interface A11yRun {
	reports: A11yReport[];
	counts: { total: number; passed: number; warning: number; failed: number; notRun: number; };
	workers: number;
	elapsedMs: number;
}
export interface AnswerDecisionGetResult extends AnswerDecisionRecord {
	decision: string;
}
export interface AnswerDecisionRecord {
	id: string;
	kind: 'answer';
	slug?: string;
	question?: string;
	chosen: 'accept' | 'reject';
	reason: string;
	answers: DecisionAnswerEntry[];
	provisional?: true;
	withdrawn?: true;
	withdrawnAt?: string;
	withdrawnReason?: string;
	decidedAt: string;
	decidedBy: DecisionActor;
}
export type ApprovalStatus = 'proposed' | 'approved' | 'deprecated';
export type Args = { [x: string]: any; };
export interface AxeException {
	rule: string;
	target: string;
	reason: string;
	matched: string[];
}
export interface AxeFinding {
	id: string;
	impact: string | null;
	help: string;
	targets: string[];
	details: string[];
}
export interface AxeOutcome {
	status: 'passed' | 'warning' | 'failed' | 'not-run';
	policy: 'error' | 'todo' | 'off' | 'disabled' | 'manual';
	reason?: string;
	violations: AxeFinding[];
	incomplete: number;
	incompleteChecks: AxeFinding[];
	exceptions: AxeException[];
	engine?: string;
}
export const BUILTIN_DEFAULTS_UPSTREAM_PREFIX: 'builtin:afd-defaults/';
export interface BaselineRequest extends ProfileRequest {
	notes?: string[];
}
export interface BenchConfig {
	specimens?: SpecimenEntry[];
	stories?: (string | StoriesSpecifier)[];
	preview?: string;
	staticDirs?: (string | { from: string; to: string; })[];
	network?: { allow?: string[]; };
	test?: { include?: string[]; exclude?: string[]; skip?: string[]; workers?: number; timeoutMs?: number; settledAccessibility?: boolean; };
	profile?: { baselines?: string; };
	coverage?: { waivers?: CoverageWaivers; };
	plugins?: string[];
	manifest?: string;
	guides?: string[];
	guideSources?: string[];
	jobSources?: string[];
	patterns?: string[];
	patternSources?: string[];
	defaults?: string;
	commandManifest?: string;
	patternBindings?: Record<string, string>;
	pack?: PackConfig;
	panel?: PanelConfig;
	contract?: { state?: { default?: 'warning' | 'error'; error?: string[]; }; };
}
export interface BenchOptions {
	root: string;
	runtimeIsolation?: 'in-process' | 'process';
	onPackProgress?: (message: string) => void;
	configFile?: string;
	executablePath?: string;
	jobSources?: JobSource[];
}
export type BlindWalkJudge = (input: BlindWalkJudgeInput) => BlindWalkJudgeResult;
export interface BlindWalkJudgeInput {
	reportA: string;
	reportB: string;
}
export interface BlindWalkJudgeResult {
	worse: 'A' | 'B' | 'same';
	why: string;
}
export interface BriefComponent {
	library?: string;
	import?: string;
	status?: 'deprecated' | 'preview';
	replacedBy?: string;
	summary?: string;
	formAssociated?: string;
	attributes?: string[];
	slots?: string[];
	events?: string[];
	commands?: string[];
	cssProperties?: string[];
	role?: string[];
	usage?: string[];
	a11y?: string[];
	example?: string;
	examples?: string[];
	themes?: string[];
	patterns?: string[];
	detail?: string;
	missing?: string[];
}
export interface BriefRequest {
	tags?: string[];
	file?: string;
	packs?: string[];
	detail?: 'brief' | 'full';
	excludeRules?: string[];
	maxBytes?: number;
}
export interface BriefResult {
	about: string;
	libraries: { library: string; title?: string; package?: string; version?: string; pack: string; }[];
	components?: Record<string, BriefComponent>;
	rules?: { id: string; text: string; for?: string[]; }[];
	catalog?: string[];
	unknown: { name: string; ambiguous?: true; nearest: string[]; }[];
	omitted: { what: string; get: string; tags?: string[]; }[];
	problems: { pack: string; code: string; message: string; }[];
}
export interface BrowserObservation {
	dom: string;
	elements: ElementObservation[];
	limitations: string[];
	events: { declared: EventDeclaration[]; history: EventRecord[]; unresolved: string[]; };
	viewport: { width: number; height: number; media: boolean; colorScheme: 'light' | 'dark'; contrast: 'more' | 'less' | 'custom' | 'no-preference'; reducedMotion: 'reduce' | 'no-preference'; language: string; devicePixelRatio: number; };
	ready: { steps: string[]; outcome: 'ready' | 'elements-undefined'; };
	plugins: { id: string; version: string | null; }[];
	resources: CaptureResources;
	evidence: EvidenceChannel;
	region?: RegionExtract;
}
export interface BrowserRuntime {
	resolve(entry: SpecimenEntry, requested: Partial<SpecimenContext>, defaults: SpecimenContext, options?: { check?: boolean; authoritative?: boolean; }): Promise<{ context: SpecimenContext; limitations: string[]; } | null>;
	cancel(): void;
	pinClock(iso: string): Promise<void>;
	advanceClock(ms: number): void;
	runJob(element: Element, entry: SpecimenEntry, context: SpecimenContext, payload: { driver: string; targets: Record<string, Target>; scenario: JobScenario; capturePlan: ResolvedJobCapture[]; bridgeToken: string; }): Promise<JobDriverResult>;
	mount(entry: SpecimenEntry, context: SpecimenContext): Promise<{ targets: Record<string, Target>; scenario: ScenarioStep[]; events: EventDeclaration[]; }>;
	checkAccessibility(): Promise<AxeOutcome>;
	installEvents(declared: EventDeclaration[]): void;
	bindEventTarget(name: string, element: Element): void;
	stepStarted(id: string | null): void;
	expect(expectation: Expectation, element?: Element, detail?: unknown): Promise<void>;
	profileMetrics(): Promise<Record<string, number | null>>;
	mountAndRun(entry: SpecimenEntry, context: SpecimenContext, options?: { settled?: boolean; }): Promise<StoryOutcome>;
	inspect(entry: SpecimenEntry, requested: Partial<SpecimenContext>, defaults: SpecimenContext, manifestSchema: ComponentSchema | null): Promise<InspectResult>;
	command(element: Element, runner: string, name: string, input: unknown): Promise<unknown>;
	capture(): BrowserObservation;
	locate(selector: string): Element[];
	normalize(html: string): Promise<string>;
	dispose(): Promise<void>;
}
export interface BuildJobCaptureItemsResult {
	items: WriteCaptureSetItem[];
	steps: JobStepResult[];
	captureSummaries: Omit<JobCaptureSummary, 'screenshot'>[];
	firstObs?: Observation;
	status: 'passed' | 'failed';
}
export interface BuildModule {
	id: string;
	chunk: string;
	category: string;
	renderedBytes: number;
	package?: { name: string; version: string; };
}
export interface BuildPointInput {
	id: string;
	entry: SpecimenEntry;
	config: Pick<LoadedConfig, 'root' | 'file' | 'schemas' | 'manifestDirectory'> & { modules?: Record<string, string>; };
	observation: Observation;
	selected: ClimbNode<ElementObservation>;
	accessible?: { role?: string; name?: string; from?: ElementObservation; };
	elementTexts?: Record<string, string>;
	slottedParents?: Readonly<Record<string, string>>;
	context: Record<string, string>;
	checkpoint?: string;
	pin?: PointerPin;
	sourceDigests: Record<string, string>;
}
export interface BuildSizeDelta {
	id: string;
	category: string;
	package?: string;
	versions?: { before?: string; after?: string; };
	before: number;
	after: number;
	delta: number;
}
export const CANONICAL_DEFAULT_PATTERNS: readonly ['alternatives-and-confidence', 'approval-request', 'batch-partial-failure', 'collection-states', 'destructive-confirm', 'error-recovery', 'evidence-and-sources', 'progress-and-plan', 'undo-offer', 'warnings-banner'];
export const CAPTURE_LABELS_FILE: 'labels.json';
export const CAPTURE_SETS_DIR: 'sets';
export const CAPTURE_VERSION: '0.10';
export const CARDS_DIR: 'specimens/cards';
export const CARDS_PAGE_FILE: 'cards.html';
export const CARD_CHOSEN_VALUES: readonly ['approve', 'request-changes', 'reject', 'defer'];
export const CARD_ID_LENGTH: 12;
export const CARD_ID_PATTERN: RegExp;
export const CARD_OWNER_VALUES: readonly ['default', 'company', 'product'];
export const CARD_SCOPE_VALUES: readonly ['release', 'guidance', 'interface'];
export const CARD_SEVERITY_VALUES: readonly ['blocker', 'major', 'minor'];
export const CARD_STATUS_VALUES: readonly ['open', 'provisional', 'approved', 'changes-requested', 'rejected', 'deferred', 'withdrawn'];
export const CARD_TRIGGER_VALUES: readonly ['split-3-to-2', 'conflicts-recorded-decision', 'no-precedent', 'guidance-change', 'irreversible-or-default', 'pre-ship-release', 'keep-waiver'];
export const COMPARE_DATA_FILE: 'compare.json';
export const COMPARE_PAGE_FILE: 'compare.html';
export const CROCKFORD_BASE32: '0123456789abcdefghjkmnpqrstvwxyz';
export type CalibrationVerdict = 'accept' | 'reject';
export type CanonicalDefaultPatternId = 'alternatives-and-confidence' | 'approval-request' | 'batch-partial-failure' | 'collection-states' | 'destructive-confirm' | 'error-recovery' | 'evidence-and-sources' | 'progress-and-plan' | 'undo-offer' | 'warnings-banner';
export interface CaptureCheckpoint {
	name: string;
	actionMode: 'play' | 'none' | 'real-input';
	ready: { steps: string[]; outcome: 'ready' | 'elements-undefined'; } & { deadlineMs: number; };
	baseline: { clock: 'real' | { pinned: string; }; random: { source: 'seeded'; seed: number; }; storage: 'empty'; };
}
export type CaptureEntryKind = 'component' | 'story' | 'job' | 'gate';
export interface CaptureFilter extends Omit<SuiteFilter, 'kind' | 'pattern'> {
	kind?: CaptureEntryKind[];
}
export interface CaptureManifest {
	captureVersion: string;
	normalizationVersion: string;
	specimenId: string;
	capturedUtc: string;
	bench: { name: string; version: string; plugins: BrowserObservation['plugins']; };
	driver: { name: 'host'; emulates: string[]; };
	checkpoint: CaptureCheckpoint;
	source: { revision: string | null; digest: string; dirty: boolean | null; };
	dependencies: string;
	browser: { name: string; version: string; platform: string; build: string | null; };
	context: RecordedContext;
	job?: CaptureManifestJob;
	set?: string;
}
export interface CaptureManifestJob {
	name: string;
	step: number;
	description: string;
}
export interface CaptureRef {
	set: string;
	id: string;
}
export interface CaptureRequest {
	id: string;
	context?: Partial<SpecimenContext>;
	checkpoint?: string;
	set?: string;
	screenshot?: string;
	timeoutMs?: number;
}
export interface CaptureResources {
	fonts: { family: string; weight: string; style: string; status: string; }[];
	remote: { url: string; status: number; }[];
}
export interface CaptureSetEntry {
	key: string;
	id: string;
	status: 'captured' | 'unavailable';
	hash: string | null;
	reason?: string;
	checkpoint?: string;
	step?: number;
	job?: string;
	axe: CaptureSetEntryAxe | null;
	observation: string | null;
	screenshot: string | null;
}
export interface CaptureSetEntryAxe {
	status: 'passed' | 'warning' | 'failed' | 'not-run';
	violations: string[];
	incomplete: number;
	incompleteChecks: { id: string; help: string; targets: string[]; }[];
}
export interface CaptureSetManifest {
	version: 1;
	set: string;
	kind: 'job' | 'capture' | 'compare';
	createdUtc: string;
	context: SpecimenContext;
	checkpoint: { name: string; actionMode: CaptureCheckpoint['actionMode']; baseline: CaptureCheckpoint['baseline']; };
	browser: { name: string; version: string; } | null;
	captureVersion: string;
	normalizationVersion: string;
	axe: boolean;
	revision: string | null;
	dirty: boolean | null;
	revisions: CaptureSetRevision[];
	captures: Record<string, CaptureSetEntry>;
}
export interface CaptureSetRequest {
	ids?: string[];
	filter?: CaptureFilter;
	context?: Partial<SpecimenContext>;
	checkpoint?: string;
	label?: string;
	axe?: boolean;
	timeoutMs?: number;
	workers?: number;
}
export interface CaptureSetRevision {
	revision: string | null;
	dirty: boolean | null;
	capturedUtc: string;
}
export interface CaptureSetRun {
	set: string;
	label: string | null;
	revision: string | null;
	dirty: boolean | null;
	counts: { captured: number; unavailable: number; axe: { passed: number; failed: number; incomplete: number; }; };
	unavailable: { id: string; reason: string; }[];
	skipped: { jobs: number; gates: number; next?: 'specimen-job-run'; gatesNext?: 'specimen-run'; reason?: string; };
}
export type CardChosen = 'reject' | 'approve' | 'request-changes' | 'defer';
export interface CardDecisionGetResult extends CardDecisionRecord {
	decision: string;
}
export interface CardDecisionRecord {
	id: string;
	kind: 'card';
	card: string;
	question: string;
	chosen: CardChosen;
	reason: string;
	refusalScope?: RefusalScope;
	regressionAccepted?: boolean;
	meantToFix?: MeantToFix;
	supersedes?: string;
	remediation?: string;
	changeSignature?: string;
	appliedPatterns?: string[];
	patternDigests?: Record<string, string>;
	decidedAt: string;
	decidedBy: DecisionActor;
}
export interface CardEffect {
	gatesBefore: { passed: number; failed: number; };
	gatesAfter: { passed: number; failed: number; };
	checksSummary?: string;
	regression: boolean;
}
export type CardOwner = 'default' | 'company' | 'product';
export type CardPatternAction = { kind: 'fork'; library: string; pattern: string; patternPath: string; source?: string; bind?: boolean; configPath?: string; } | { kind: 'merge'; library: string; pattern: string; patternPath: string; upstreamLibrary: string; upstreamPattern: string; upstreamVersion: string; upstreamDigests: Record<string, string>; upstreamPath: string; localDigest?: string; configPath?: string; stagedPattern: Record<string, unknown>; };
export interface CardRisk {
	affects: string[];
	undoable: boolean;
}
export type CardScope = 'release' | 'guidance' | 'interface';
export type CardSeverity = 'blocker' | 'major' | 'minor';
export type CardStatus = 'approved' | 'open' | 'provisional' | 'changes-requested' | 'rejected' | 'deferred' | 'withdrawn';
export type CardTrigger = 'pre-ship-release' | 'keep-waiver' | EscalationTrigger;
export interface CardUnmeasuredEntry {
	area: string;
	reason: string;
	addToMeasure: string;
}
export interface CardVisual {
	kind: 'captures' | 'transcript' | 'diff';
	before?: string;
	after?: string;
	context?: { state?: string; viewport?: string; theme?: string; modality?: 'pointer' | 'keyboard' | 'screen-reader' | 'low-vision'; };
	summary: string;
}
export interface CardWhy {
	findings: { summary: string; evidence: 'observed' | 'hypothesis'; }[];
	evidenceForBothSides?: { for: string[]; against: string[]; };
	reviewerCount: number;
	split: string;
	trigger: CardTrigger;
}
export interface ChannelDifference {
	channel: 'dom' | 'a11y' | 'layout' | 'styles' | 'state' | 'events';
	target?: string;
	property?: string;
	left: unknown;
	right: unknown;
}
export interface CheckpointCaptureInput {
	key: string;
	name: string;
	step: number;
	observation: Observation;
	screenshotSource: string | null;
}
export interface CheckpointsRequest {
	id: string;
	checkpoints?: string[];
	context?: Partial<SpecimenContext>;
	label?: string;
	axe?: boolean;
	timeoutMs?: number;
	pin?: JobPin;
}
export interface CheckpointsRun {
	set: string;
	label: string | null;
	id: string;
	revision: string | null;
	dirty: boolean | null;
	pinned: PinnedBaseline;
	captures: JobCaptureSummary[];
	counts: { captured: number; unavailable: number; axe: { passed: number; failed: number; incomplete: number; }; };
}
export interface ChoiceDecisionGetResult extends Omit<ChoiceDecisionRecord, 'evidence'> {
	decision: string;
	evidence: DecisionEvidenceRef & { captures: DecisionEvidenceCapture[]; };
}
export interface ChoiceDecisionRecord {
	id: string;
	kind: 'choice';
	slug: string;
	status: 'current' | 'superseded';
	question: string;
	variants: string[];
	chosen: string;
	kept: string[];
	discarded: string[];
	discardedAt?: Record<string, string>;
	reason: string;
	evidence: DecisionEvidenceRef;
	subjects: DecisionSubjects;
	answers?: DecisionAnswerEntry[];
	supersedes?: string;
	decidedAt: string;
	decidedBy: DecisionActor;
}
export interface ClaimRecord {
	target: string;
	ref: string | null;
	obligation: string;
	checkpoint: string;
	expectations: string[];
	source: 'play' | 'declared';
	checked?: boolean;
}
export interface ClimbNode<T = unknown> {
	readonly value: T;
	readonly tag: string;
	readonly role?: string;
	readonly name?: string;
	readonly ariaHidden?: boolean;
	readonly presentational?: boolean;
	parent(): ClimbNode<T> | null;
	shadowHost(): ClimbNode<T> | null;
	shadowChildren(): readonly ClimbNode<T>[];
	children(): readonly ClimbNode<T>[];
	composedParent?(): ClimbNode<T> | null;
}
export interface ClimbOptions {
	depth?: 'deepest';
}
export interface ClimbResult<T = unknown> {
	selected: ClimbNode<T>;
	accessible?: { role?: string; name?: string; from: ClimbNode<T>; };
}
export interface CommandManifest {
	app?: string;
	defaultsVersion?: string;
	localLibrary?: string;
	consumer?: string;
	commands: (string | CommandManifestEntry)[];
}
export interface CommandManifestEntry {
	name: string;
	description?: string;
	mutation?: boolean;
	undoable?: boolean;
	destructive?: boolean;
	confirmPrompt?: string;
	approval?: boolean | Record<string, unknown>;
	executionTime?: 'instant' | 'fast' | 'slow' | 'long-running';
	batch?: boolean;
	returnsCollection?: boolean;
	returnsPlan?: boolean;
	returnsAlternatives?: boolean;
	returnsConfidence?: boolean;
	returnsSources?: boolean;
	returnsReasoning?: boolean;
	returnsWarnings?: boolean;
	errors?: (string | CommandManifestErrorEntry)[];
	states?: CommandManifestStateDeclaration[];
}
export interface CommandManifestErrorEntry {
	code: string;
	retryable?: boolean;
	message?: string;
}
export interface CommandManifestStateDeclaration {
	id?: string;
	trigger: string;
	pattern: string;
	setup?: string;
}
export interface CommandRunner {
	commands?(element: Element): string[] | undefined;
	run(element: Element, name: string, input: unknown): unknown;
}
export interface CompareCapture {
	id: string;
	status: 'captured' | 'unavailable';
	axe: 'passed' | 'warning' | 'failed' | 'not-run';
	violations: string[];
	screenshot: string | null;
	reason?: string;
}
export interface CompareDifference {
	id: string;
	against: string;
	status: 'changed' | 'no-change-observed' | 'insufficient-evidence';
	channels: ('dom' | 'a11y' | 'layout' | 'styles' | 'state' | 'events')[];
}
export interface ComparePageCapture {
	id: string;
	title?: string;
	status: 'captured' | 'unavailable';
	axe: 'passed' | 'warning' | 'failed' | 'not-run';
	violations: string[];
	incompleteChecks: { id: string; help: string; targets: string[]; }[];
	screenshot: string | null;
	reason?: string;
}
export interface ComparePageData {
	version: 1;
	set: string;
	context: SpecimenContext;
	checkpoint: string;
	revision: string | null;
	dirty: boolean | null;
	captures: ComparePageCapture[];
	differences: ComparePageDifference[];
}
export interface ComparePageDifference {
	id: string;
	against: string;
	status: 'changed' | 'no-change-observed' | 'insufficient-evidence';
	channels: ('dom' | 'a11y' | 'layout' | 'styles' | 'state' | 'events')[];
	items: ChannelDifference[];
	limitations: string[];
}
export interface CompareRequest {
	ids: string[];
	context?: Partial<SpecimenContext>;
	checkpoint?: string;
	timeoutMs?: number;
	workers?: number;
}
export interface CompareRun {
	set: string;
	context: SpecimenContext;
	checkpoint: string;
	captures: CompareCapture[];
	differences: CompareDifference[];
	page: string;
}
export interface Completeness {
	status: 'complete' | 'partial' | 'unsupported' | 'not-requested';
	scope: string;
	reasons: string[];
}
export interface ComponentCoverage {
	tag: string;
	sources: string[];
	cases: number;
	obligations: CoverageObligation[];
	counts: Record<CoverageLevel, number>;
	openEnded: string[];
	unknownToSchema: string[];
	jobs?: JobComponentCoverage;
}
export interface ComponentSchema {
	tag: string;
	sources: string[];
	module?: string;
	properties: PropertySchema[];
	attributes: PropertySchema[];
	slots: { name: string; description?: string; }[];
	events: { name: string; type?: string; description?: string; }[];
	cssProperties: { name: string; default?: string; description?: string; }[];
	commands: { id: string; label?: string; description?: string; }[];
	unknown: string[];
}
export interface ComposedTokens {
	tokens: Record<string, { id: string; map: string; }>;
	aliases: Record<string, { target: string; resolved: string | null; map: string; }>;
	versions: Record<string, string>;
	problems: string[];
}
export interface ContractFinding {
	code: string;
	severity: 'warning' | 'error';
	message: string;
	suggestion: string;
	component?: string;
	file?: string;
	attribute?: string;
	property?: string;
	story?: string;
}
export interface ContractRequest {
	component?: string;
	filter?: SuiteFilter;
	timeoutMs?: number;
	workers?: number;
	keepPackPass?: boolean;
}
export interface ContractRun {
	rules: string[];
	valid: boolean;
	findings: ContractFinding[];
	counts: { errors: number; warnings: number; };
	stats: { components: number; storyFiles: number; scoped: boolean; };
	cases: { total: number; passed: number; failed: { id: string; message: string; }[]; };
	workers: number;
	packPass?: { kept: boolean; reason: string; cases: number; };
	elapsedMs: number;
}
export interface CopyOrigin {
	id: string;
	checkpoint?: string;
	context?: Partial<SpecimenContext>;
	target?: PatternTarget;
}
export interface CopyRenderRequest {
	id: string;
	checkpoint?: string;
	context?: Partial<SpecimenContext>;
	target?: PatternTarget;
	extract?: RegionExtractRequest;
	remount?: string;
	isolated?: boolean;
	screenshot?: string;
}
export interface CopyRenderResult {
	ref: string | null;
	region: RegionExtract | null;
	elements: ElementObservation[];
	errors: string[];
	ready: 'ready' | 'elements-undefined' | null;
	rolesRead: boolean;
	screenshot: string | null;
}
export interface CopySourceRecord {
	pattern: string;
	name: string;
	status: 'complete' | 'draft';
	lifecycle?: PatternStatus;
	replacedBy?: string;
	editedInPlace: boolean;
	origin: CopyOrigin;
	dependencies: string[];
	tokens: string[];
	themeStylesheet?: string;
	stripped: StrippedItem[];
	setup?: string;
	contexts?: ImplementationContexts;
	revision: string;
	fingerprint: string;
	changeNote?: string;
}
export interface CoverageClaim {
	target: string;
	obligation: string;
	checkpoint: string;
	expectations: string[];
}
export interface CoverageEvidence {
	specimen: string;
	checkpoint: string;
	target: string;
	expectations?: string[];
}
export type CoverageLevel = 'verified' | 'asserted' | 'represented' | 'missing' | 'unknown';
export interface CoverageObligation {
	id: string;
	kind: 'default' | 'property' | 'slot' | 'event' | 'command' | 'form';
	level: CoverageLevel;
	evidence: CoverageEvidence[];
	evidenceCount: number;
	reason?: string;
	waiver?: string;
}
export type CoverageObligations = 'schema-partitions@1' | 'jobs@1';
export interface CoverageRequest {
	component?: string;
	pattern?: string;
	filter?: SuiteFilter;
	obligations?: CoverageObligations;
	captures?: string;
	timeoutMs?: number;
	workers?: number;
}
export interface CoverageRun {
	obligations: string;
	complete: boolean;
	components: ComponentCoverage[];
	counts: Record<CoverageLevel, number>;
	waived: number;
	waivers: { version: string | null; unused: CoverageWaivers['entries']; };
	invalidClaims: { specimen: string; target: string; obligation: string; reason: string; }[];
	guides?: GuideCoverage;
	patterns?: PatternCoverage;
	cases: { total: number; passed: number; failed: { id: string; message: string; }[]; skipped: number; };
	workers: number;
	elapsedMs: number;
}
export interface CoverageWaivers {
	version: string;
	entries: { component: string; obligation: string; reason: string; }[];
}
export const DECISIONS_DIR: string;
export const DECISION_ID_LENGTH: 12;
export const DECISION_ID_PATTERN: RegExp;
export const DEFAULT_CALIBRATION_COUNT: 5;
export const DEFAULT_NOTE_LIST_LIMIT: 20;
export const DEFAULT_PANEL_SIZE: 5;
export const DEFAULT_PATTERNS_LIBRARY: 'afd-defaults';
export const DEFAULT_PATTERNS_SEMVER: '1.0.0';
export const DEFAULT_PATTERNS_VERSION: 'afd-defaults@1.0.0';
export const DEFAULT_PATTERN_LIBRARY: 'local';
export const DEFAULT_PIN: {
	readonly x: number;
	readonly y: number;
}
export const DEFAULT_STORY_FILES: '**/*.stories.{js,jsx,mjs,ts,tsx}';
export const DEFAULT_THEME_THRESHOLD: 0.02;
export const DEFAULT_WALK_MAX_ACTIONS: 60;
export const DEFAULT_WALK_TIMEOUT_MS: number;
export interface DecisionActor {
	kind: DecisionActorKind;
	id?: string;
	channel?: 'review-page' | 'cli' | 'mcp-relay';
	reviewers?: string[];
	split?: string;
}
export type DecisionActorKind = 'person' | 'panel' | 'script' | 'test';
export interface DecisionAnswerCause {
	channel: 'dom' | 'a11y' | 'layout' | 'styles' | 'state' | 'events';
	target?: string;
	property?: string;
	left?: unknown;
	right?: unknown;
}
export interface DecisionAnswerEntry {
	item: string;
	kind?: 'changed' | 'insufficient-evidence' | 'incomplete-check';
	id?: string;
	ids?: string[];
	check?: string;
	cause?: DecisionAnswerCause;
	fingerprint: string;
}
export interface DecisionCheckEntry {
	decision: string;
	question: string;
	chosen: string;
	reason: string;
	supersedes?: string;
	matched: DecisionCheckMatch;
}
export interface DecisionCheckMatch {
	files?: string[];
	specimens?: string[];
	tokens?: string[];
}
export interface DecisionCheckRequest {
	files?: string[];
	specimens?: string[];
	tokens?: string[];
}
export interface DecisionCheckResult {
	decisions: DecisionCheckEntry[];
}
export interface DecisionDiscardExport {
	module: string;
	exportName: string;
}
export interface DecisionDiscardRequest {
	decision: string;
	variants: string[];
}
export interface DecisionDiscardResult {
	discarded: string[];
	kept: string[];
	exports: DecisionDiscardExport[];
	revision: string | null;
}
export interface DecisionEvidenceCapture {
	key: string;
	id: string;
	status: 'captured' | 'unavailable';
	hash: string | null;
	checkpoint?: string;
	axe: 'passed' | 'warning' | 'failed' | 'not-run';
	violations?: string[];
	screenshot: string | null;
	reason?: string;
}
export interface DecisionEvidenceManifest {
	version: 1;
	set: string;
	kind: 'job' | 'capture' | 'compare';
	context: SpecimenContext;
	checkpoint: string;
	revision: string | null;
	dirty: boolean | null;
	captures: DecisionEvidenceCapture[];
}
export interface DecisionEvidenceRef {
	set: string;
	dir: string;
}
export interface DecisionGetRequest {
	decision: string;
}
export type DecisionGetResult = ChoiceDecisionGetResult | AnswerDecisionGetResult | CardDecisionGetResult;
export interface DecisionListEntry {
	decision: string;
	question: string;
	chosen: string;
	stale: string[];
	kind?: 'answer' | 'card' | 'choice';
	card?: string;
	released?: boolean;
	release?: string;
	refusalScope?: RefusalScope;
	meantToFix?: MeantToFix;
}
export interface DecisionListRequest {
	kind?: 'answer' | 'card' | 'choice' | 'all';
	released?: boolean;
	limit?: number;
	after?: string;
}
export interface DecisionListResult {
	decisions: DecisionListEntry[];
	undecided: UndecidedComparison[];
	total?: number;
	next?: string;
}
export interface DecisionPanelProvenance {
	reviewers: string[];
	split: string;
}
export type DecisionRecord = AnswerDecisionRecord | CardDecisionRecord | ChoiceDecisionRecord;
export interface DecisionRecordMultiResult {
	decisions: DecisionRecordSingleResult[];
}
export interface DecisionRecordRequest {
	slug?: string;
	question?: string;
	set?: string;
	supersedes?: string | string[];
	items?: string[];
	card?: string;
	cards?: string[];
	chosen: string;
	reason?: string;
	subjects?: DecisionSubjects;
	refusalScope?: RefusalScope;
	regressionAccepted?: boolean;
	meantToFix?: MeantToFix;
	remediation?: string;
	provisional?: boolean;
	panel?: DecisionPanelProvenance;
	changeAuthor?: string;
}
export type DecisionRecordResult = DecisionRecordSingleResult | DecisionRecordMultiResult;
export interface DecisionRecordSingleResult {
	decision: string;
	kind: 'answer' | 'card' | 'choice';
	path: string;
	chosen: string;
	card?: string;
	kept?: string[];
	supersedes?: string;
	superseded?: string;
	answers?: DecisionAnswerEntry[];
	evidence?: DecisionEvidenceRef;
	evidenceDir?: string;
	subjects?: DecisionSubjects;
	refusalScope?: RefusalScope;
	regressionAccepted?: boolean;
	meantToFix?: MeantToFix;
	appliedPatterns?: string[];
	provisional?: true;
}
export interface DecisionRestoreRequest {
	decision: string;
	variants: string[];
}
export interface DecisionRestoreResult {
	kept: string[];
	discarded: string[];
}
export interface DecisionSubjects {
	specimens?: string[];
	files?: string[];
	tokens?: string[];
}
export type Decorator<TArgs = Args> = (story: (update?: Partial<StoryContext<TArgs>>) => unknown, context: StoryContext<TArgs>) => unknown;
export interface DesignCardListRequest {
	scope?: CardScope | 'all';
	card?: string;
	status?: 'open' | 'changes-requested' | 'deferred' | 'withdrawn' | 'all';
	severity?: CardSeverity;
	includeProvisional?: boolean;
	includeDecided?: boolean;
	limit?: number;
	after?: string;
}
export interface DesignCardListResult {
	page: string;
	cards: DesignCardSummary[];
	total: number;
	more: number;
	next?: string;
	unmeasured: CardUnmeasuredEntry[];
}
export interface DesignCardRecord {
	card: string;
	run?: string;
	scope: CardScope;
	what: string;
	owner: CardOwner;
	touches: string[];
	severity: CardSeverity;
	visual: CardVisual;
	why: CardWhy;
	effect: CardEffect;
	risk: CardRisk;
	status: CardStatus;
	changeSignature?: string;
	patternAction?: CardPatternAction;
	decision?: string;
	createdAt?: string;
}
export interface DesignCardSummary {
	card: string;
	run?: string;
	what: string;
	owner: CardOwner;
	touches: string[];
	severity: CardSeverity;
	visual: CardVisual;
	why: CardWhy;
	effect: CardEffect;
	risk: CardRisk;
	status: CardStatus;
}
export interface DesignObserveMetrics extends DesignObserveMetricsSummary {
	before?: DesignObserveMetricsSummary;
}
export interface DesignObserveMetricsSummary {
	runs: number;
	completionRate: number;
	unexpectedFailures: number;
	repeats: number;
	outsideSteps: number;
}
export interface DesignObserveRequest {
	decision: string;
	journal: string;
	beforeJournal?: string;
}
export interface DesignObserveResult {
	decision: string;
	releasedAt: string;
	meantToFix?: { job: string; target: string; };
	status: DesignObserveStatus;
	metrics: DesignObserveMetrics;
	note: string;
	unmeasured: UnmeasuredEntry[];
}
export type DesignObserveStatus = 'improved' | 'unchanged' | 'regressed' | 'insufficient-data';
export interface DesignReleaseManifest {
	version: 1;
	release: string;
	scope: CardScope | 'all';
	releasedAt: string;
	decisions: string[];
	releasedBy: { kind: 'person' | 'test'; id?: string; channel?: 'review-page' | 'cli' | 'mcp-relay'; };
}
export interface DesignReleaseRequest {
	release: string;
	decisions: string[];
	scope?: CardScope | 'all';
	releasedAt?: string;
}
export interface DesignReleaseResult {
	release: string;
	manifestPath: string;
	releasedAt: string;
	decisions: string[];
	nextSteps: string[];
	unmeasured: CardUnmeasuredEntry[];
}
export interface DesignStateEntry {
	id: string;
	command: string;
	trigger: string;
	pattern: string;
	source: DesignStateSource;
	approvalStatus: ApprovalStatus;
	setup: string;
}
export type DesignStateSource = 'default' | 'product' | 'copied' | 'replaced';
export interface DesignStatesRequest {
	commands?: string[];
	scenario?: string;
	consumer?: string;
	includeProposed?: boolean;
	limit?: number;
	after?: string;
}
export interface DesignStatesResult {
	defaultsVersion: string;
	states: DesignStateEntry[];
	next?: string;
	nextSteps: string[];
	unmeasured: UnmeasuredEntry[];
}
export interface DiffOptions {
	allowContextDifferences?: (keyof SpecimenContext)[];
	requireVisual?: boolean;
}
export interface DiffRequest extends DiffOptions {
	left: DiffSide;
	right: DiffSide;
}
export type DiffSide = Observation | CaptureRef;
export interface DiscardDecisionOptions {
	entries?: readonly SpecimenEntry[];
	modules?: Readonly<Record<string, string>>;
	revision?: string | null;
	getRevision?: () => Promise<string | null>;
}
export interface Discovery {
	entries: SpecimenEntry[];
	projectTags: string[];
	projectAnnotations: string[];
	errors: DiscoveryProblem[];
	warnings: DiscoveryProblem[];
	files: string[];
	patternBindings?: StoryPatternBinding[];
}
export class DiscoveryError extends Error {
	constructor(problems: string[]);
	readonly problems: string[];
	readonly code: 'SPECIMEN_DISCOVERY_FAILED';
}
export interface DiscoveryProblem {
	importPath?: string;
	exportName?: string;
	code: string;
	message: string;
}
export const EVIDENCE_DIR: string;
export interface ElementAccessibilityStates {
	checked?: boolean | 'mixed';
	pressed?: boolean | 'mixed';
	selected?: boolean;
	expanded?: boolean;
	disabled?: boolean;
	invalid?: boolean | 'grammar' | 'spelling';
	readonly?: boolean;
	required?: boolean;
	level?: number;
}
export interface ElementObservation {
	ref: string;
	tag: string;
	attributes: Record<string, string>;
	box: { x: number; y: number; width: number; height: number; };
	scroll: { width: number; height: number; clientWidth: number; clientHeight: number; };
	styles: Record<string, string>;
	state: Record<string, string | number | boolean | null>;
	accessibility?: { role: string; name: string; states?: ElementAccessibilityStates; };
}
export type EscalationTrigger = 'split-3-to-2' | 'conflicts-recorded-decision' | 'no-precedent' | 'guidance-change' | 'irreversible-or-default';
export interface EventDeclaration {
	type: string;
	target?: string;
}
export interface EventExpectation {
	event: string;
	target?: string;
	since: string;
	timeoutMs?: number;
	absent?: boolean;
	id?: string;
}
export interface EventRecord {
	type: string;
	target: string | null;
	step: string | null;
	composed: boolean;
	bubbles: boolean;
	trusted: boolean;
	detail: unknown;
}
export interface EvidenceChannel {
	expectations: ExpectationRecord[];
	claims: ClaimRecord[];
	commands: string[];
	formData: string[];
	validity: string[];
	attributesSet: string[];
	state?: StateRecord[];
}
export type Expectation = EventExpectation | StateExpectation | FormExpectation | ValidityExpectation | (A11yExpectation & { id?: string; }) | (FocusExpectation & { id?: string; }) | (LayoutExpectation & { id?: string; });
export interface ExpectationRecord {
	id: string;
	kind: 'play' | 'a11y' | 'layout' | 'state' | 'event' | 'form' | 'validity' | 'focus';
	target: string | null;
	event?: string;
	absent?: boolean;
	detail?: unknown;
}
export interface FinalizeCheckpointsOptions {
	root: string;
	id: string;
	context: SpecimenContext;
	axe: boolean;
	pin?: JobPin;
	label?: string;
	revision: string | null;
	dirty: boolean | null;
	captures: readonly CheckpointCaptureInput[];
}
export interface FinalizeJobRunOptions {
	root: string;
	entry: SpecimenEntry;
	scenario: JobScenario;
	capturePlan: readonly ResolvedJobCapture[];
	driverResult: JobDriverResult;
	capturedByKey: ReadonlyMap<string, { observation: Observation; screenshotSource: string | null; }>;
	context: SpecimenContext;
	axe: boolean;
	pin?: JobPin;
	label?: string;
	revision: string | null;
	dirty: boolean | null;
}
export interface FocusExpectation {
	target: string;
	focus: boolean;
	timeoutMs?: number;
}
export interface FormExpectation {
	target: string;
	form: { name: string; value: string | null; };
	timeoutMs?: number;
	id?: string;
}
export interface FormatPointerInput {
	specimen: string;
	context?: Record<string, string>;
	checkpoint?: string;
	ref: string;
	text?: string;
	depth?: 'deepest';
	pin?: PointerPin;
}
export interface GateFailure {
	stepId: string;
	kind: 'render' | 'a11y' | 'layout' | 'event' | 'form' | 'validity' | 'focus' | 'target' | 'action';
	code?: 'TARGET_NOT_FOUND' | 'TARGET_AMBIGUOUS';
	message: string;
}
export interface GateOutcome {
	status: 'passed' | 'failed' | 'out-of-context';
	reason?: string;
	failures: GateFailure[];
}
export interface GateRun {
	id: string;
	outcome: GateOutcome;
	observation: Observation | null;
}
export interface GuideCoverage {
	obligations: string;
	complete: boolean;
	statements: GuideStatementCoverage[];
	counts: Record<GuideLevel, number>;
	invalidClaims: { specimen: string; target: string; obligation: string; reason: string; }[];
}
export type GuideLevel = 'verified' | 'authored';
export type GuidePatternClaim = string | { library: string; pattern: string; };
export interface GuideSource {
	id: string;
	version?: string;
	rules(context: GuideSourceContext): readonly GuideSourceRule[] | Promise<readonly GuideSourceRule[]>;
}
export interface GuideSourceContext {
	root: string;
	base: string;
	schemas: Readonly<Record<string, ComponentSchema>>;
	read(path: string): Promise<string>;
}
export interface GuideSourceRule {
	id: string;
	text: string;
	appliesTo: { tags?: string[]; attributes?: string[]; };
}
export interface GuideStatementCoverage {
	id: string;
	kind: 'a11y' | 'usage' | 'rule';
	tag?: string;
	file: string;
	level: GuideLevel;
	evidence: { specimen: string; checkpoint: string; target: string; expectations: string[]; }[];
	evidenceCount: number;
}
export const INTERACTIVE_ROLES: ReadonlySet<string>;
export interface ImplementationContexts {
	viewport?: { minWidth?: number; maxWidth?: number; minHeight?: number; maxHeight?: number; };
	themes?: ('light' | 'dark' | 'high-contrast')[];
	reason: string;
}
export type InspectRequest = {
	id: string;
	context?: Partial<SpecimenContext> | undefined;
	timeoutMs?: number | undefined;
}
export interface InspectResult {
	id: string;
	component: string | null;
	schema: ComponentSchema | null;
	args: Record<string, unknown>;
	context: SpecimenContext;
	story?: { name: string; tags: string[]; globals: Record<string, unknown>; parameters: Record<string, unknown>; play: boolean; decorators: number; render: 'story' | 'meta' | 'project' | 'default'; unsupported: string[]; projectPolicy: string | null; };
	limitations: string[];
	plugins: { id: string; runners: string[]; themes: string[]; tokens: string | null; }[];
}
export const JOBS_COVERAGE_OBLIGATIONS: 'jobs@1';
export interface JobBeforeAction {
	action: SpecimenAction;
}
export interface JobCapturePoint {
	after: string;
	name: string;
	before?: JobBeforeAction[];
}
export interface JobCaptureSelection {
	step: number;
	name?: string;
	before?: JobBeforeAction[];
}
export type JobCaptureStatus = 'captured' | 'unchanged' | 'not-taken';
export interface JobCaptureSummary {
	key: string;
	name: string;
	step: number;
	status: JobCaptureStatus;
	screenshot: string | null;
	reason?: string;
}
export interface JobComponentCoverage {
	reachedBy: JobCoverageReach[];
	unreached: string[];
	reason?: string;
}
export interface JobConfig {
	scenario: string;
	target: string;
	runner?: string;
	pin?: JobPin;
	captures: JobCapturePoint[];
}
export interface JobCoverageCapture {
	id?: string;
	key: string;
	name: string;
	step: number;
	observation: Observation;
}
export interface JobCoverageReach {
	key: string;
	name: string;
	step: number;
}
export interface JobCreateRequest {
	id: string;
	title?: string;
	scenario: string;
	module: string;
	exportName: string;
	target: string;
	runner?: string;
	pin?: JobPin;
	captures: (number | JobCaptureSelection)[];
}
export interface JobCreateResult {
	written: string;
	entry: SpecimenEntry & { kind: 'job'; job: JobConfig; };
}
export interface JobDriver {
	run(host: JobDriverHost): Promise<JobDriverResult>;
}
export interface JobDriverHost {
	element: Element;
	targets: Record<string, Target>;
	entry: SpecimenEntry;
	context: SpecimenContext;
	scenario: JobScenario;
	capturePlan: readonly ResolvedJobCapture[];
	signal: AbortSignal;
	runCommand(runner: string, target: string, name: string, input: unknown): Promise<unknown>;
	runActions(actions: readonly JobBeforeAction[]): Promise<number>;
	captureStep(args: { key: string; name: string; step: number; description?: string; actions?: number; }): Promise<{ screenshot: string | null; }>;
	advanceClock(ms: number): void;
}
export interface JobDriverResult {
	status: 'passed' | 'failed';
	steps: JobDriverStepOutcome[];
}
export interface JobDriverStepOutcome {
	step: number;
	description?: string;
	command?: string;
	status: 'passed' | 'failed' | 'skipped';
	error?: string;
	actions?: number;
}
export interface JobPin {
	clock?: string;
}
export interface JobRun {
	set: string;
	label: string | null;
	id: string;
	job: string;
	scenario: string;
	status: 'passed' | 'failed';
	pinned: PinnedBaseline;
	steps: JobStepResult[];
	captures: JobCaptureSummary[];
	counts: { captured: number; unavailable: number; axe: { passed: number; failed: number; incomplete: number; }; };
}
export interface JobRunRequest {
	id: string;
	context?: Partial<SpecimenContext>;
	label?: string;
	axe?: boolean;
	timeoutMs?: number;
	pin?: JobPin;
	scenario?: JobScenario;
}
export interface JobScenario {
	job: string;
	name?: string;
	description?: string;
	fixture?: unknown;
	steps: JobScenarioStep[];
}
export interface JobScenarioStep {
	step: number;
	command: string;
	description?: string;
	input?: Record<string, unknown>;
	expect?: unknown;
	continueOnFailure?: boolean;
}
export interface JobSource {
	id: string;
	version?: string;
	supports?(scenarioPath: string, entry: SpecimenEntry): boolean;
	parseScenario(context: JobSourceContext): JobScenario | Promise<JobScenario>;
}
export interface JobSourceContext {
	root: string;
	base: string;
	entry: SpecimenEntry;
	scenarioPath: string;
	read(path: string): Promise<string>;
}
export interface JobStepCaptureSummary {
	key: string;
	name: string;
	status: JobCaptureStatus;
	reason?: string;
	actions?: number;
}
export interface JobStepResult {
	step: number;
	description?: string;
	command?: string;
	status: 'passed' | 'failed' | 'skipped';
	error?: string;
	capture?: JobStepCaptureSummary;
}
export const LABEL_PATTERN: RegExp;
export interface LayoutExpectation {
	target: string;
	layout: { minHeight?: number; minWidth?: number; noOverflow?: boolean; noOuterMargin?: boolean; };
	timeoutMs?: number;
}
export const MAX_CALIBRATION_COUNT: 100;
export const MAX_NOTE_ASSIGNEE_LENGTH: 200;
export const MAX_NOTE_FILE_BYTES: 65536;
export const MAX_NOTE_LIST_LIMIT: 100;
export const MAX_NOTE_REASON_LENGTH: 2000;
export const MAX_NOTE_RESOLVE_IDS: 100;
export const MAX_NOTE_TEXT_LENGTH: 4000;
export const MAX_PANEL_SIZE: 15;
export const MAX_POINTER_TEXT_LENGTH: 200;
export const MAX_POINT_CHILDREN: 12;
export const MAX_POINT_SIBLINGS: 8;
export const MAX_POINT_TEXT_LENGTH: 200;
export const MAX_WALK_ACTIONS: 500;
export const MODALITY_TOOL_POLICIES: {
	pointer: ModalityToolPolicy;
	keyboard: ModalityToolPolicy;
	"screen-reader": ModalityToolPolicy;
	"low-vision": ModalityToolPolicy;
}
export const MODALITY_VALUES: readonly ['pointer', 'keyboard', 'screen-reader', 'low-vision'];
export interface MatrixAxes {
	theme?: string[];
	viewport?: { width: number; height: number; }[];
	container?: { width: number; height?: number; }[];
	locale?: string[];
	reducedMotion?: ('no-preference' | 'reduce')[];
	motion?: ('natural' | 'settled')[];
}
export interface MatrixCell {
	context: Partial<SpecimenContext>;
	status: 'captured' | 'unavailable';
	reason?: string;
	diff: { status: ObservationDiff['status']; channels: string[]; differences: number; limitations: string[]; } | null;
	observation?: Observation;
}
export interface MatrixRequest {
	id: string;
	axes: MatrixAxes;
	checkpoint?: string;
	context?: Partial<SpecimenContext>;
	timeoutMs?: number;
	workers?: number;
	observations?: boolean;
}
export interface MatrixRun {
	id: string;
	checkpoint: string;
	axes: string[];
	cells: MatrixCell[];
	counts: { total: number; captured: number; unavailable: number; changed: number; unchanged: number; insufficient: number; };
	elapsedMs: number;
}
export interface MeantToFix {
	job: string;
	target: string;
}
export interface Meta<TArgs = Args> extends Annotations<TArgs> {
	title?: string;
	id?: string;
	component?: string;
	subcomponents?: Record<string, unknown>;
	includeStories?: RegExp | string[];
	excludeStories?: RegExp | string[];
}
export interface MetricSummary {
	min: number;
	median: number;
	max: number;
}
export interface MigrateRequest {
	files?: string[];
	apply?: boolean;
	helpers?: boolean;
}
export interface MigrationReport {
	mode: 'preview' | 'apply';
	files: { importPath: string; component: { status: 'present' | 'proposed' | 'manual'; tag?: string; reason: string; candidates: string[]; }; retained: string[]; imports: { source: string; names: string[]; typeOnly: boolean; native?: string; reason: string; }[]; manual: string[]; diff?: string; applied: boolean; }[];
	problems: string[];
	summary: { files: number; present: number; proposed: number; manual: number; applied: number; };
}
export type Modality = 'pointer' | 'keyboard' | 'screen-reader' | 'low-vision';
export interface ModalityToolPolicy {
	modality: Modality;
	viewport: { width: number; height: number; };
	showsScreenshot: boolean;
	allowedTools: readonly string[];
	forbiddenTools: readonly string[];
}
export interface ModalityToolbox {
	readonly modality: Modality;
	readonly allowedTools: readonly string[];
	readonly viewport: { width: number; height: number; };
	readonly showsScreenshot: boolean;
	invoke(tool: string, input?: Record<string, unknown>): Promise<unknown>;
	readonly calls: readonly { tool: string; input?: Record<string, unknown>; }[];
}
export interface MountHandle {
	element: HTMLElement;
	ready?: Promise<void>;
	dispose?: () => void | Promise<void>;
}
export const NORMALIZATION_VERSION: '0.2';
export const NOTES_DIR: string;
export const NOTE_ID_LENGTH: 12;
export const NOTE_ID_PATTERN: RegExp;
export const NOTE_OUTCOMES: readonly ['fixed', 'declined', 'duplicate', 'obsolete', 'withdrawn'];
export interface NativeAccessibility {
	disabled?: { reason: string; };
	exceptions?: { rule: string; target: string; reason: string; }[];
}
export interface Note {
	id: string;
	text: string;
	subject: NoteSubject;
	pin: { x: number; y: number; };
	state: NoteState;
	orphaned: boolean;
	assignee?: string;
	resolution?: NoteResolution;
	history: NoteHistoryEntry[];
}
export type NoteAddRequest = { point: string; text: string; assignee?: string; timeoutMs?: number; } | { pointer: string; text: string; assignee?: string; timeoutMs?: number; };
export interface NoteCheckRequest {
	specimen?: string;
	timeoutMs?: number;
}
export interface NoteCheckResult {
	checked: number;
	orphaned: string[];
	weakened: string[];
	unchecked: NoteCheckUnchecked[];
	restored: string[];
}
export interface NoteCheckUnchecked {
	specimen: string;
	reason: 'render-failed' | 'specimen-missing';
	notes: string[];
}
export interface NoteEvidence {
	revision?: string;
	capture?: string;
}
export type NoteHistoryChange = 'resolved' | 'moved' | 'reopened';
export interface NoteHistoryEntry {
	change: NoteHistoryChange;
	reason: string;
	outcome?: NoteOutcome;
	evidence?: NoteEvidence;
	at?: string;
}
export interface NoteListRequest {
	specimen?: string;
	state?: NoteListState;
	assignee?: string;
	orphaned?: boolean;
	limit?: number;
	after?: string;
}
export interface NoteListResult {
	notes: Note[];
	next?: string;
}
export type NoteListState = 'all' | NoteState;
export type NoteMoveRequest = { id: string; point: string; reason?: string; timeoutMs?: number; } | { id: string; pointer: string; reason?: string; timeoutMs?: number; };
export type NoteOutcome = 'withdrawn' | 'fixed' | 'declined' | 'duplicate' | 'obsolete';
export interface NoteReopenRequest {
	id: string;
	reason?: string;
}
export interface NoteResolution {
	outcome: NoteOutcome;
	reason: string;
	evidence?: NoteEvidence;
}
export type NoteResolutionStatus = 'intact' | 'weakened' | 'orphaned';
export type NoteResolveRequest = { id: string; outcome: NoteOutcome; reason?: string; evidence?: NoteEvidence; } | { ids: string[]; outcome: NoteOutcome; reason?: string; evidence?: NoteEvidence; };
export interface NoteResolveResult {
	resolved: Note[];
	skipped: NoteResolveSkipped[];
}
export interface NoteResolveSkipped {
	id: string;
	code: 'NOTE_ALREADY_RESOLVED' | 'NOTE_NOT_FOUND';
	reason: string;
}
export interface NoteResult {
	note: Note;
}
export type NoteState = 'open' | 'resolved';
export interface NoteSubject {
	specimen: string;
	checkpoint?: string;
	context: Record<string, string>;
	accessible: { role?: string; name?: string; from?: string; };
	identity: { strongest: 'role-name' | 'component-position' | 'ref'; roleName?: { role: string; name: string; }; componentPosition?: { tag: string; index: number; }; ref: string; };
}
export const OBSERVE_CAUSATION_NOTE: 'Movement after release is observation, not proof of causation; command journals correlate with release timing and cannot isolate concurrent product, seasonal, or traffic changes.';
export interface Observation {
	manifest: CaptureManifest;
	channels: { dom: { raw: string; normalized: string; }; a11y: { snapshot: string; axe: 'not-run' | AxeOutcome; }; events: { declared: EventDeclaration[]; history: EventRecord[]; }; evidence: EvidenceChannel; elements: ElementObservation[]; console: { errors: string[]; warnings: string[]; }; visual: { path: string | null; }; };
	completeness: Record<'dom' | 'a11y' | 'layout' | 'styles' | 'events' | 'tokens' | 'visual', Completeness>;
}
export interface ObservationDiff {
	status: 'changed' | 'no-change-observed' | 'insufficient-evidence';
	differences: ChannelDifference[];
	limitations: string[];
}
export const PANEL_CALIBRATIONS_DIR: 'panel-calibrations';
export const PANEL_RUNS_DIR: 'panel-runs';
export const PATTERNS_OBLIGATIONS: 'patterns@1';
export const POINTER_INVALID: 'POINTER_INVALID';
export const POINTS_DIR: string;
export const POINT_ID_LENGTH: 12;
export const POINT_ID_PATTERN: RegExp;
export const POINT_SOURCE_DIGEST_LENGTH: 16;
export interface PackBuildRequest {
	component?: string;
	timeoutMs?: number;
	workers?: number;
	index?: PackIndex;
	reusePass?: boolean;
}
export interface PackBuildRun {
	library: string;
	files: Record<string, string>;
	problems: { code: string; path: string; at?: string; message: string; }[];
	components: { tag: string; gaps: { kind: string; section?: string; name?: string; }[]; }[];
	omitted: { tag: string; field: string; reason: string; }[];
	guides: { verified: number; authored: number; invalidClaims: { specimen: string; target: string; obligation: string; reason: string; }[]; claimed: number; };
	examples: { kept: number; leftOut: { tag: string; from: string; reason: string; }[]; };
	selection: { component: string | null; complete: boolean; reason: string; };
	index?: PackIndex;
	firstPass?: { reused: boolean; reason: string; };
	cases: { total: number; passed: number; failed: { id: string; message: string; }[]; retried: string[]; unstable: string[]; skipped: number; };
	elapsedMs: number;
}
export interface PackCheckRequest extends PackRequest {
	fingerprintsOnly?: boolean;
}
export interface PackCheckRun extends PackReport {
	valid: boolean;
	changed: string[];
	added: string[];
	removed: string[];
}
export interface PackConfig {
	library: string;
	title: string;
	prefix: string;
	directory: string;
	package: string;
	import?: string;
	examples?: number;
	dependencies?: string[];
	localElements?: PackLocalElements;
	themeStylesheet?: string;
}
export interface PackExportRequest {
	directory: string;
	revision?: string;
}
export interface PackExportRun {
	library: string;
	directory: string;
	digest: string;
	files: string[];
	keptPackToml: boolean;
}
export interface PackFingerprintCheckRun {
	valid: boolean;
	stale: StaleCopyEntry[];
	changedTags: string[];
	elapsedMs: number;
}
export interface PackIndex {
	bundle: string;
	config: string;
	cases: Record<string, string[]>;
}
export interface PackLocalElements {
	manifest?: string;
	tags?: string[];
}
export type PackReport = Omit<PackBuildRun, 'files'> & { directory: string; };
export interface PackRequest {
	component?: string;
	timeoutMs?: number;
	workers?: number;
	allowFailed?: string[];
	reusePass?: boolean;
}
export interface PackRun extends PackReport {
	written: string[];
	removed: string[];
}
export interface PageCheckError {
	kind: 'render' | 'play' | 'file' | 'page' | 'console' | 'accessibility';
	message: string;
	suggestion?: string;
}
export interface PageCheckOptions {
	root: string;
	configFile?: string;
	executablePath?: string;
}
export interface PageCheckPage {
	story: string;
	id: string;
	valid: boolean;
	errors: PageCheckError[];
	moreErrors?: number;
	undefinedElements: string[];
	notChecked: string[];
	accessibility: { checked: boolean; reason?: string; violations: PageCheckRule[]; undecided: PageCheckRule[]; };
	screenshot: string | null;
}
export interface PageCheckRequest {
	file: string;
	context?: Partial<SpecimenContext>;
	timeoutMs?: number;
}
export interface PageCheckResult {
	file: string;
	valid: boolean;
	errors: PageCheckError[];
	stories: PageCheckPage[];
}
export interface PageCheckRule {
	rule: string;
	impact: string | null;
	help: string;
	targets: string[];
	more?: number;
	detail?: string;
}
export interface PanelCalibrateEvidence {
	visual?: string;
	walk?: string;
}
export interface PanelCalibrateItem {
	item: string;
	summary: string;
	evidence: PanelCalibrateEvidence;
	panelVerdict?: CalibrationVerdict;
}
export interface PanelCalibrateJudgement {
	item: string;
	verdict: CalibrationVerdict;
	reason?: string;
}
export interface PanelCalibrateRecordRequest {
	action: 'record';
	sample: string;
	judgements: PanelCalibrateJudgement[];
}
export type PanelCalibrateRequest = PanelCalibrateSampleRequest | PanelCalibrateRecordRequest;
export interface PanelCalibrateResult {
	sample: string;
	items: PanelCalibrateItem[];
	recorded?: number;
	disagreed?: number;
	disagreementRate?: number;
	reopenedCards?: string[];
	unmeasured: UnmeasuredEntry[];
}
export interface PanelCalibrateSampleRequest {
	action: 'sample';
	count?: number;
	seed?: number;
}
export interface PanelCalibrationSampleRecord {
	version: 1;
	sample: string;
	createdAt: string;
	seed?: number;
	status: 'open' | 'recorded';
	items: { item: string; run: string; summary: string; evidence: PanelCalibrateEvidence; panelVerdict: CalibrationVerdict; }[];
	recordedAt?: string;
	judgements?: PanelCalibrateJudgement[];
	disagreed?: number;
	disagreementRate?: number;
	reopenedCards?: string[];
}
export interface PanelConfig {
	personas?: PersonaDefinition[];
	jobs?: string[];
	scenariosDir?: string;
	driver?: string;
	allowUnverifiedLocal?: boolean;
	changeAuthors?: Record<string, string>;
	memberCostUsd?: number;
}
export interface PanelReviewBudget {
	maxRounds?: number;
	maxCostUsd?: number;
}
export interface PanelReviewCaptures {
	before?: string;
	after?: string;
}
export interface PanelReviewEscalatedItem {
	card: string;
	trigger: EscalationTrigger;
	split?: string;
	question: string;
	evidenceForBothSides: { for: string[]; against: string[]; };
}
export interface PanelReviewOverlap {
	families: string[];
	sharedFindings: number;
	uniqueFindings: number;
}
export interface PanelReviewProvisionalItem {
	item: string;
	summary: string;
	decidedBy: { kind: 'panel'; reviewers: string[]; split: string; };
	provisional: true;
}
export type PanelReviewRequest = PanelReviewRunRequest | PanelReviewWithdrawRequest;
export type PanelReviewResult = PanelReviewRunResult | PanelReviewWithdrawResult;
export interface PanelReviewRunRecord {
	version: 1;
	run: string;
	change: string;
	derivedAuthor?: string;
	round: number;
	panelSize: number;
	jobs: string[];
	target: string;
	appDate: string;
	captures?: PanelReviewCaptures;
	walks: string[];
	families: string[];
	costUsd: number;
	status: 'withdrawn' | 'active';
	createdAt: string;
	withdrawnAt?: string;
	withdrawnReason?: string;
	provisionalItems: StoredProvisionalAgreement[];
	escalatedCards: string[];
	findingKeys: string[];
}
export interface PanelReviewRunRequest {
	action?: 'review';
	change: string;
	author?: string;
	jobs: string[];
	target: string;
	appDate: string;
	captures?: PanelReviewCaptures;
	panelSize?: number;
	budget?: PanelReviewBudget;
	baseline?: string;
}
export interface PanelReviewRunResult {
	run: string;
	round: number;
	panelSize: number;
	walks: string[];
	overlap: PanelReviewOverlap;
	provisional: PanelReviewProvisionalItem[];
	escalated: PanelReviewEscalatedItem[];
	stoppedBy: PanelReviewStoppedBy;
	nextSteps: string[];
	unmeasured: UnmeasuredEntry[];
}
export type PanelReviewStoppedBy = 'budget' | 'converged' | 'gate-regression' | 'no-new-findings' | null;
export interface PanelReviewWithdrawRequest {
	action: 'withdraw';
	run: string;
	reason: string;
}
export interface PanelReviewWithdrawResult {
	run: string;
	withdrawn: true;
	withdrawnCards: string[];
	withdrawnProvisional: number;
	preservedDecidedCards: string[];
	reason: string;
}
export type PanelWalkDriver = (context: PanelWalkDriverContext) => Promise<PanelWalkDriverResult>;
export interface PanelWalkDriverContext {
	job: string;
	script: string;
	expectedSteps: string[];
	persona: PersonaDefinition;
	modality: Modality;
	target: string;
	appDate?: string;
	maxActions: number;
	prompt: string;
	toolbox: ModalityToolbox;
	signal?: AbortSignal;
	allowedOrigins?: readonly string[];
}
export interface PanelWalkDriverResult {
	transcript: string;
	actions?: number;
	journal?: WalkJournalEntry[];
	findings: WalkFinding[];
}
export interface PanelWalkRecord {
	version: 1;
	walk: string;
	recordedUtc: string;
	target: string;
	appDate?: string;
	viewport: { width: number; height: number; };
	allowedTools: string[];
	prompt: string;
	endingLine: string;
	transcript: string;
	journal: WalkJournalEntry[];
	expectedSteps: string[];
	result: PanelWalkResult;
}
export interface PanelWalkRequest {
	job: string;
	persona: string;
	modality: Modality;
	target: string;
	appDate?: string;
	maxActions?: number;
	baselineWalk?: string;
	requestedTools?: string[];
}
export interface PanelWalkResult {
	walk: string;
	job: string;
	persona: string;
	modality: Modality;
	ending: 'done' | 'stopped';
	actions: number;
	path: WalkPathMetrics;
	findings: WalkFinding[];
	comparison?: WalkPairwiseComparison;
	unmeasured: WalkUnmeasuredEntry[];
}
export type PatternApprovalStatus = 'proposed' | 'approved' | 'deprecated';
export interface PatternBatchPreviewEntry {
	pattern: string;
	name: string;
	file: string;
	tags: string[];
	origin: CopyOrigin;
	canAutoRefresh: boolean;
	reason?: string;
}
export interface PatternBatchRefreshResult {
	dryRun: boolean;
	preview?: PatternBatchPreviewEntry[];
	refreshed: PatternSaveResult[];
	downgraded: { pattern: string; name: string; code: 'COPY_DOWNGRADE_REFUSED'; stripped: StrippedItem[]; errors: string[]; differences?: string[]; suggestion?: string; }[];
	failed: { pattern: string; name: string; code: string; message: string; suggestion?: string; }[];
}
export interface PatternCompareBulkEntry {
	pattern: string;
	source: PatternCompareSource;
	counts: { changedHere: number; changedUpstream: number; changedBoth: number; droppedHere: number; addedUpstream: number; declined: number; };
	waivers: number;
}
export interface PatternCompareBulkResult {
	patterns: PatternCompareBulkEntry[];
	nextSteps: string[];
	unmeasured: UnmeasuredEntry[];
}
export interface PatternCompareRequest {
	pattern?: string;
	upstreamVersion?: string;
	onlyChanged?: boolean;
}
export type PatternCompareResult = PatternCompareSingleResult | PatternCompareBulkResult;
export interface PatternCompareSingleResult {
	pattern: string;
	source: PatternCompareSource;
	statements: PatternCompareStatement[];
	waivers: WaivedKeepEntry[];
	nextSteps: string[];
	unmeasured: UnmeasuredEntry[];
}
export interface PatternCompareSource {
	library: string;
	pattern: string;
	baseVersion: string;
	currentVersion: string;
}
export interface PatternCompareStatement {
	id: string;
	section: PatternStatementSection;
	status: PatternCompareStatus;
	waiverReason?: string;
	localText?: string;
	upstreamText?: string;
}
export type PatternCompareStatus = 'unchanged' | 'declined' | 'changed-here' | 'changed-upstream' | 'changed-both' | 'dropped-here' | 'added-upstream';
export interface PatternCoverage {
	obligations: 'patterns@1';
	complete: boolean;
	reason?: string;
	implementations: PatternImplementationCoverage[];
	counts: Record<PatternCoverageLevel, number>;
}
export type PatternCoverageLevel = 'verified' | 'missing' | 'out-of-context' | 'ungated';
export interface PatternDerivedFrom {
	library: string;
	pattern: string;
	version: string;
	revision: string;
	statements: Record<string, string>;
	declined?: Record<string, string>;
}
export interface PatternFile {
	pattern: string;
	summary?: string;
	status?: PatternStatus;
	approvalStatus?: PatternApprovalStatus;
	derivedFrom?: PatternDerivedFrom;
	waivedKeep?: WaivedKeepEntry[];
	replacedBy?: string;
	scope: PatternScope;
	facets?: Record<string, string[]>;
	useWhen?: PatternStatement[];
	avoidWhen?: PatternStatement[];
	keep?: PatternKeepStatement[];
	customize?: PatternStatement[];
	setups?: Record<string, PatternSetup>;
	gates?: Record<string, PatternGate>;
}
export interface PatternForkRequest {
	source: string;
	target?: string;
	bind?: boolean;
}
export interface PatternForkResult {
	pattern: string;
	path: string;
	approvalStatus: 'proposed';
	derivedFrom: PatternDerivedFrom;
	bindingStatus: 'pending-approval' | 'unbound';
	card: string;
	nextSteps: string[];
}
export interface PatternGate {
	setup: string;
	context?: Partial<Omit<SpecimenContext, 'themeMedia'>>;
	scenario: PortableScenarioStep[];
}
export interface PatternImplementationCoverage {
	patternLibrary: string;
	pattern: string;
	kind: 'component' | 'copy' | 'case';
	tag?: string;
	name?: string;
	case?: string;
	contexts?: ImplementationContexts;
	keep: PatternKeepCoverage[];
}
export interface PatternKeepCoverage {
	id: string;
	level: PatternCoverageLevel;
	reason?: string;
}
export interface PatternKeepStatement extends PatternStatement {
	gate?: string;
}
export interface PatternMergeRequest {
	pattern: string;
	upstreamVersion?: string;
	accept?: string[];
	decline?: string[];
	waivers?: WaivedKeepEntry[];
	resolutions?: PatternMergeResolution[];
}
export interface PatternMergeResolution {
	id: string;
	text: string;
	gate?: string;
	setup?: string;
}
export interface PatternMergeResult {
	pattern: string;
	card: string;
	upstreamVersion: string;
	upstreamDigests: Record<string, string>;
	accepted: string[];
	declined: string[];
	stagedStatus: 'proposed';
	nextSteps: string[];
}
export interface PatternSaveRequest {
	pattern?: string;
	name?: string;
	id?: string;
	target?: PatternTarget;
	point?: string;
	checkpoint?: string;
	context?: Partial<SpecimenContext>;
	setup?: string;
	createPattern?: boolean;
	replace?: boolean;
	allowDowngrade?: boolean;
	changeNote?: string;
	lifecycle?: PatternStatus;
	replacedBy?: string;
	refreshStale?: boolean;
	dryRun?: boolean;
}
export interface PatternSaveResult {
	pattern: string;
	implementation: string;
	status: 'complete' | 'draft';
	lifecycle: PatternStatus;
	replacedBy?: string;
	revision: string;
	fingerprint: string;
	tokens: string[];
	themeStylesheet?: string;
	written: string[];
	created: { pattern: boolean; copy: boolean; };
	stripped: StrippedItem[];
	remount: { same: boolean; errors: string[]; differences?: string[]; };
	screenshot: string;
	gaps: ('useWhen' | 'avoidWhen' | 'keep' | 'customize' | 'summary')[];
}
export type PatternScope = 'control' | 'composition';
export interface PatternSetup {
	text: string;
	targets: Record<string, PatternTarget>;
}
export interface PatternSetupBinding {
	library?: string;
	pattern: string;
	setup: string;
}
export interface PatternStatement {
	id: string;
	text: string;
	approvalStatus?: PatternApprovalStatus;
}
export type PatternStatementSection = 'useWhen' | 'avoidWhen' | 'keep' | 'customize';
export type PatternStatus = 'deprecated' | 'stable' | 'preview';
export interface PatternTarget {
	role: string | string[];
	name?: string;
	nameStartsWith?: string;
	nameContains?: string;
}
export interface PersonaDefinition {
	id: string;
	modality: Modality;
	name?: string;
	stance?: string;
	card?: string;
	family?: string;
}
export interface PinnedBaseline {
	clock: string;
	random: 'seeded';
}
export interface Point {
	id: string;
	specimen: string;
	checkpoint?: string;
	context: Record<string, string>;
	element: { ref: string; tag: string; text: string; box: { x: number; y: number; width: number; height: number; }; };
	accessible: { role?: string; name?: string; from?: string; };
	identity: { strongest: 'role-name' | 'component-position' | 'ref'; roleName?: { role: string; name: string; }; componentPosition?: { tag: string; index: number; }; ref: string; };
	component?: { tag: string; module?: string; };
	source: { specimen: { module: string; exportName: string; }; component?: { module: string; }; revision?: string; digest?: string; digests: Record<string, string>; };
	ancestors: PointNodeSummary[];
	neighbourhood: { pageData: true; parent?: PointNodeSummary; siblings: PointNodeSummary[]; children: PointNodeSummary[]; omitted: { siblings: number; children: number; }; };
	pin: { x: number; y: number; };
	check: { command: 'specimen-point-check'; when: 'before editing source for this point'; };
}
export interface PointCheckRequest {
	id: string;
	timeoutMs?: number;
}
export interface PointCheckResult {
	status: 'current' | 'stale';
	changed: string[];
}
export interface PointContextInput {
	viewport?: string | { width: number; height: number; };
	container?: string | { width: number; height?: number; };
	theme?: 'light' | 'dark' | 'high-contrast';
	locale?: string;
	pointer?: 'coarse' | 'fine' | undefined;
	reducedMotion?: 'no-preference' | 'reduce';
	motion?: 'natural' | 'settled';
	themeMedia?: 'browser-default' | undefined;
}
export type PointMoveDirection = 'component' | 'parent' | 'child' | 'next' | 'previous';
export interface PointMoveRequest {
	id: string;
	to: PointMoveDirection;
	index?: number;
	timeoutMs?: number;
}
export interface PointNodeSummary {
	tag: string;
	role?: string;
	name?: string;
}
export type PointRequest = { pointer: string; timeoutMs?: number; } | { id: string; context?: PointContextInput; checkpoint?: string; target: PointTarget; timeoutMs?: number; };
export interface PointResult {
	point: Point;
}
export type PointTarget = { selector: string; } | { role: string; name?: string; };
export class PointerError extends Error {
	constructor(message: string, details?: Record<string, unknown> | undefined, suggestion?: string);
	readonly code: 'POINTER_INVALID';
	readonly suggestion: string;
	readonly details?: Record<string, unknown>;
}
export interface PointerPin {
	x: number;
	y: number;
}
export type PortableAction = { click: string; } | { focus: string; } | { hover: string; } | { fill: string; value: string; } | { press: string; target?: string; };
export interface PortableEventExpectation {
	event: StandardDomEvent;
	target?: string;
	since: string;
	timeoutMs?: number;
	absent?: boolean;
}
export type PortableExpectation = A11yExpectation | FocusExpectation | LayoutExpectation | PortableEventExpectation | Omit<FormExpectation, 'id'> | Omit<ValidityExpectation, 'id'>;
export type PortableScenarioStep = { id: string; action: PortableAction; } | { id: string; expect: PortableExpectation; };
export interface Preview extends Annotations<Args> {
	initialGlobals?: Record<string, unknown>;
	globalTypes?: Record<string, unknown>;
}
export interface ProfileBaseline {
	storyId?: string;
	runner?: string;
	baseUrl?: string;
	viewport: string;
	checkpoint?: string;
	browser?: string;
	runs: number;
	capturedAt: string;
	source?: { revision: string | null; dirty: boolean | null; };
	summary: { paints?: Partial<{ firstContentfulPaintMs: MetricSummary | null; }> | undefined; timings?: Partial<{ domContentLoadedMs: MetricSummary | null; loadMs: MetricSummary | null; readyMs: MetricSummary | null; captureMs: MetricSummary | null; }> | undefined; dom?: Partial<{ totalElements: MetricSummary | null; customElements: MetricSummary | null; shadowHosts: MetricSummary | null; }> | undefined; resources?: Partial<{ requestCount: MetricSummary | null; transferSizeBytes: MetricSummary | null; }> | undefined; memory?: Partial<{ usedJSHeapSizeBytes: MetricSummary | null; }> | undefined; console?: Partial<{ errorCount: number; warningCount: number; }> | undefined; };
	budgets: { firstContentfulPaintMs?: number | null; totalElements?: number | null; requestCount?: number | null; transferSizeBytes?: number | null; usedJSHeapSizeBytes?: number | null; consoleErrorCount?: number | null; consoleWarningCount?: number | null; };
	notes: string[];
}
export interface ProfileBaselines {
	version?: string;
	description?: string;
	stories: Record<string, ProfileBaseline>;
}
export interface ProfileComparison {
	status: 'passed' | 'failed' | 'warnings' | 'not-comparable';
	reason?: string;
	baseline: { capturedAt: string; runs: number; runner: string | null; };
	errors: ProfileFinding[];
	warnings: ProfileFinding[];
}
export interface ProfileFinding {
	code: string;
	metric: string;
	current: number;
	allowed: number;
	message: string;
}
export interface ProfileFlag {
	code: string;
	severity: 'warning' | 'high';
	message: string;
}
export interface ProfileReport {
	id: string;
	checkpoint: string;
	runs: number;
	viewport: string | null;
	browser: string | null;
	samples: ProfileSample[];
	summary: ProfileSummary | null;
	flags: ProfileFlag[];
	comparison: ProfileComparison | null;
	provenance: { runner: string; capturedAt: string; source: { revision: string | null; dirty: boolean | null; } | null; };
	error?: string;
}
export interface ProfileRequest {
	id?: string;
	filter?: SuiteFilter;
	runs?: number;
	checkpoint?: string;
	context?: Partial<SpecimenContext>;
	timeoutMs?: number;
}
export interface ProfileRun {
	reports: ProfileReport[];
	counts: { total: number; passed: number; warnings: number; failed: number; notComparable: number; noBaseline: number; errored: number; };
	orphanedBaselines: string[];
	elapsedMs: number;
}
export interface ProfileSample {
	firstContentfulPaintMs: number | null;
	domContentLoadedMs: number;
	loadMs: number;
	readyMs: number;
	captureMs: number;
	totalElements: number;
	customElements: number;
	shadowHosts: number;
	requestCount: number;
	transferSizeBytes: number;
	usedJSHeapSizeBytes: number;
	consoleErrors: number;
	consoleWarnings: number;
}
export interface ProfileSummary {
	paints: { firstContentfulPaintMs: MetricSummary | null; };
	timings: { domContentLoadedMs: MetricSummary | null; loadMs: MetricSummary | null; readyMs: MetricSummary | null; captureMs: MetricSummary | null; };
	dom: { totalElements: MetricSummary | null; customElements: MetricSummary | null; shadowHosts: MetricSummary | null; };
	resources: { requestCount: MetricSummary | null; transferSizeBytes: MetricSummary | null; };
	memory: { usedJSHeapSizeBytes: MetricSummary | null; };
	console: { errorCount: number; warningCount: number; };
}
export interface PropertySchema {
	name: string;
	type?: string;
	attribute?: string;
	values?: SchemaValue[];
	default?: string;
	description?: string;
}
export const REFUSAL_SCOPE_VALUES: readonly ['unsafe', 'wrong-for-context', 'not-a-priority'];
export const RELEASES_DIR: 'specimens/releases';
export const RELEASE_ID_PATTERN: RegExp;
export const REVIEW_PAGE_FILE: 'review.html';
export const RUN_ID_LENGTH: 12;
export const RUN_ID_PATTERN: RegExp;
export interface RecordDecisionOptions {
	decidedBy?: DecisionActor;
	humanConfirmed?: boolean;
	invokingActorKind?: 'person' | 'script' | 'test' | 'human' | 'agent' | 'service';
	actorId?: string;
	changeAuthor?: string;
	expectedCardDigests?: Readonly<Record<string, string>>;
	now?: () => Date;
	resolveReviewItem?: (item: string) => Promise<ResolvedReviewItem>;
}
export interface RecordedContext extends SpecimenContext {
	pixelRatio: number;
	observed: { width: number; height: number; media: boolean; colorScheme: 'light' | 'dark'; contrast: 'more' | 'less' | 'custom' | 'no-preference'; reducedMotion: 'reduce' | 'no-preference'; language: string; devicePixelRatio: number; };
	resources: CaptureResources;
}
export type RefusalScope = 'unsafe' | 'wrong-for-context' | 'not-a-priority';
export interface RegionExtract {
	tag: string;
	html: string;
	css: string;
	scripts: number;
	handlers: number;
	bindings: Record<string, string[]>;
	texts: Record<string, string>;
	rules: string[];
	own: string[];
	ownSheet: string;
	ancestors: string[];
	globals: string[];
	unmanifested: string[];
	removed: string[];
	tags: string[];
	kept: string[];
}
export interface RegionExtractRequest {
	ref: string;
	allowedTags: string[];
	audit?: boolean;
}
export interface ResolvedJobCapture {
	after: string;
	name: string;
	step: number;
	key: string;
	before: JobBeforeAction[];
}
export interface ResolvedPatternTarget {
	library: string;
	pattern: string;
	file: string;
	data: PatternFile;
}
export interface ResolvedReviewItem {
	entry: DecisionAnswerEntry;
	afterSet: string;
	touchedChoices: string[];
	question: string;
}
export interface ResolvedUpstreamPattern {
	library: string;
	pattern: string;
	version: string;
	revision: string;
	cardUpstreamPath: string;
	absolutePath: string;
	raw: Record<string, unknown>;
	data: PatternFile;
}
export interface RestoreDecisionOptions {
	entries?: readonly SpecimenEntry[];
	modules?: Readonly<Record<string, string>>;
	checkExport?: (variant: string, entry?: SpecimenEntry) => Promise<boolean>;
}
export interface ReviewBlockingItem {
	kind: 'rejected' | 'unavailable' | 'axe-failed';
	ids: string[];
	item?: string;
	reason?: string;
	violations?: string[];
}
export interface ReviewCaptureRef {
	key: string;
	before?: string;
	after: string;
}
export interface ReviewDecisionRef {
	decision: string;
	reason: string;
}
export interface ReviewOpenItem {
	item: string;
	kind: 'changed' | 'insufficient-evidence' | 'incomplete-check';
	ids: string[];
	cause?: DecisionAnswerCause;
	check?: string;
	limitation?: string;
	question: string;
	options: ['accept', 'reject'];
	captures: ReviewCaptureRef[];
	decisions: ReviewDecisionRef[];
	note?: string;
}
export interface ReviewPageAnswerSummary {
	decision: string;
	kind: 'answer' | 'choice';
	chosen: string;
	item: string;
	ids: string[];
	reason: string;
	decidedAt: string;
	decidedBy: DecisionActor;
	status: 'rejected' | 'answered';
}
export interface ReviewPageCapturePreview {
	key: string;
	beforeScreenshot: string | null;
	afterScreenshot: string | null;
}
export interface ReviewPageData extends ReviewResult {
	theme: string;
	previews: Record<string, ReviewPageCapturePreview[]>;
	matchedAnswers: ReviewPageAnswerSummary[];
}
export interface ReviewRequest {
	before: string;
	after: string;
	ids?: string[];
}
export interface ReviewResult {
	before: ReviewSetSummary;
	after: ReviewSetSummary;
	open: ReviewOpenItem[];
	blocking: ReviewBlockingItem[];
	settled: ReviewSettledCounts;
	page: string;
}
export interface ReviewSetSummary {
	set: string;
	label?: string;
	revision: string | null;
	dirty: boolean | null;
}
export interface ReviewSettledCounts {
	unchanged: number;
	kept: number;
	answered: number;
}
export interface RunPanelCalibrateOptions {
	humanConfirmed?: boolean;
	invokingActorKind?: 'person' | 'panel' | 'script' | 'test' | 'agent';
	actorId?: string;
	now?: () => Date;
}
export interface RunPanelReviewOptions {
	actorId?: string;
	changeAuthor?: string;
	driver?: PanelWalkDriver;
	timeoutMs?: number;
	signal?: AbortSignal;
	blindJudge?: BlindWalkJudge;
	now?: () => Date;
	recordProvisional?: (input: { items: string[]; chosen: 'accept' | 'reject'; reason: string; reviewers: string[]; split: string; changeAuthor: string; }) => Promise<{ decision?: string; } | undefined>;
}
export interface RunPanelWalkOptions {
	driver?: PanelWalkDriver;
	timeoutMs?: number;
	signal?: AbortSignal;
	blindJudge?: BlindWalkJudge;
}
export type RunRequest = Omit<CaptureRequest, 'checkpoint' | 'set'> & { capture?: SuiteCapture; };
export const SAMPLE_ID_LENGTH: 12;
export const SAMPLE_ID_PATTERN: RegExp;
export const SET_ID_PATTERN: RegExp;
export const SPECIMENS_DIR: 'specimens';
export const SPECIMEN_DATA_DIR: '.specimen';
export type ScenarioStep = { id?: string; action: SpecimenAction; } | { id?: string; command: { runner: string; name: string; target: string; input?: unknown; }; } | { id?: string; expect: Expectation; } | { capture: string; };
export type SchemaValue = string | number | boolean | null;
export interface ServeOptions extends Pick<BenchOptions, 'root' | 'configFile'> {
	port?: number;
	host?: string;
	onReloadError?: (error: Error) => void;
}
export type SpecimenAction = { click: string; } | { focus: string; } | { hover: string; } | { fill: string; value: string; } | { press: string; target?: string; };
export interface SpecimenBench {
	list(filter?: SpecimenListFilter): SpecimenEntry[];
	validate(target?: ValidationTarget): ValidationReport;
	render(request: CaptureRequest): Promise<Observation>;
	captureSet(request?: CaptureSetRequest): Promise<CaptureSetRun>;
	compare(request: CompareRequest): Promise<CompareRun>;
	captureCheckpoints(request: CheckpointsRequest): Promise<CheckpointsRun>;
	createJob(request: JobCreateRequest): Promise<JobCreateResult>;
	runJob(request: JobRunRequest): Promise<JobRun>;
	diff(request: DiffRequest): Promise<ObservationDiff>;
	review(request: ReviewRequest): Promise<ReviewResult>;
	run(request: RunRequest): Promise<StoryRun | GateRun>;
	runSuite(request?: SuiteRequest): Promise<SuiteRun>;
	a11y(request?: A11yRequest): Promise<A11yRun>;
	themes(request?: ThemesRequest): Promise<ThemesRun>;
	coverage(request?: CoverageRequest): Promise<CoverageRun>;
	contract(request?: ContractRequest): Promise<ContractRun>;
	suggest(request: SuggestRequest): Promise<SuggestRun>;
	profile(request?: ProfileRequest): Promise<ProfileRun>;
	matrix(request: MatrixRequest): Promise<MatrixRun>;
	recordBaseline(request: BaselineRequest): Promise<ProfileRun>;
	inspect(request: InspectRequest): Promise<InspectResult>;
	migrate(request?: MigrateRequest): Promise<MigrationReport>;
	pack(request?: PackRequest): Promise<PackRun>;
	packCheck(request: { fingerprintsOnly: true; }): Promise<PackFingerprintCheckRun>;
	packCheck(request?: PackRequest & { fingerprintsOnly?: false; }): Promise<PackCheckRun>;
	packCheck(request?: PackCheckRequest): Promise<PackCheckRun | PackFingerprintCheckRun>;
	packExport(request: PackExportRequest): Promise<PackExportRun>;
	point(request: PointRequest): Promise<PointResult>;
	pointMove(request: PointMoveRequest): Promise<PointResult>;
	pointCheck(request: PointCheckRequest): Promise<PointCheckResult>;
	noteAdd(request: NoteAddRequest): Promise<NoteResult>;
	noteList(request?: NoteListRequest): Promise<NoteListResult>;
	noteCheck(request?: NoteCheckRequest): Promise<NoteCheckResult>;
	noteMove(request: NoteMoveRequest): Promise<NoteResult>;
	noteResolve(request: NoteResolveRequest): Promise<NoteResolveResult>;
	noteReopen(request: NoteReopenRequest): Promise<NoteResult>;
	recordDecision(request: DecisionRecordRequest, options?: RecordDecisionOptions): Promise<DecisionRecordResult>;
	getDecision(request: DecisionGetRequest): Promise<DecisionGetResult>;
	listDecisions(request?: DecisionListRequest): Promise<DecisionListResult>;
	checkDecisions(request?: DecisionCheckRequest): Promise<DecisionCheckResult>;
	discardDecision?(request: DecisionDiscardRequest, options?: DiscardDecisionOptions): Promise<DecisionDiscardResult>;
	restoreDecision?(request: DecisionRestoreRequest, options?: RestoreDecisionOptions): Promise<DecisionRestoreResult>;
	designStates(request?: DesignStatesRequest): Promise<DesignStatesResult>;
	panelWalk(request: PanelWalkRequest, options?: RunPanelWalkOptions): Promise<PanelWalkResult>;
	panelReview(request: PanelReviewRequest, options?: RunPanelReviewOptions): Promise<PanelReviewResult>;
	panelCalibrate(request: PanelCalibrateRequest, options?: RunPanelCalibrateOptions): Promise<PanelCalibrateResult>;
	listDesignCards(request?: DesignCardListRequest): Promise<DesignCardListResult>;
	recordDesignRelease(request: DesignReleaseRequest, options?: RecordDecisionOptions): Promise<DesignReleaseResult>;
	designObserve(request: DesignObserveRequest): Promise<DesignObserveResult>;
	patternFork(request: PatternForkRequest): Promise<PatternForkResult>;
	patternCompare(request?: PatternCompareRequest): Promise<PatternCompareResult>;
	patternMerge(request: PatternMergeRequest): Promise<PatternMergeResult>;
	patternSave(request: PatternSaveRequest): Promise<PatternSaveResult | PatternBatchRefreshResult>;
	brief?(request: BriefRequest): Promise<BriefResult>;
	pageCheck?(request: PageCheckRequest): Promise<PageCheckResult>;
	build(outDir: string): Promise<{ directory: string; shellBytes: number; budget: number; files: string[]; }>;
	close(): Promise<void>;
}
export interface SpecimenContext {
	viewport: { width: number; height: number; };
	container?: { width: number; height?: number; };
	theme: 'light' | 'dark' | 'high-contrast';
	locale: string;
	pointer?: 'coarse' | 'fine';
	reducedMotion: 'no-preference' | 'reduce';
	motion: 'natural' | 'settled';
	themeMedia?: 'browser-default';
}
export interface SpecimenDefinition {
	args?: Record<string, unknown>;
	render?: (args: Record<string, unknown>) => HTMLElement | MountHandle | Promise<HTMLElement | MountHandle>;
	targets?: Record<string, Target>;
	scenario?: ScenarioStep[];
	ready?: () => void | Promise<void>;
	dispose?: () => void | Promise<void>;
	a11y?: NativeAccessibility;
	events?: EventDeclaration[];
	coverage?: CoverageClaim[];
	patternSetup?: PatternSetupBinding;
	contexts?: ImplementationContexts;
}
export interface SpecimenEntry {
	id: string;
	title: string;
	module: string;
	exportName: string;
	kind?: SpecimenListKind;
	component?: string;
	story?: StoryIdentity;
	job?: JobConfig;
	themes?: ThemeSupport;
	patternSetup?: PatternSetupBinding;
	pattern?: SpecimenListPatternMeta;
	contexts?: ImplementationContexts;
	observe?: Record<string, string[]>;
	state?: Record<string, StateWatch>;
	remount?: string;
	extract?: RegionExtractRequest;
	isolated?: boolean;
}
export type SpecimenHostError = Error & { code?: string; suggestion?: string; details?: Record<string, unknown>; };
export interface SpecimenListFilter {
	kind?: SpecimenListKind;
	component?: string;
	pattern?: string;
	match?: string;
	limit?: number;
	after?: string;
}
export type SpecimenListKind = 'component' | 'story' | 'job' | 'gate' | 'native';
export interface SpecimenListPatternMeta {
	library: string;
	pattern: string;
	setup: string;
	gate?: string;
}
export interface SpecimenModule {
	default?: { component?: string; args?: Record<string, unknown>; render?: SpecimenDefinition['render']; };
	[name: string]: unknown;
}
export interface SpecimenPlugin {
	id: string;
	version?: string;
	schema?(tag: string, schema: ComponentSchema | undefined): ComponentSchema | undefined | Promise<ComponentSchema | undefined>;
	themes?: Record<string, ThemePreset>;
	tokens?: TokenMap;
	runners?: Record<string, CommandRunner>;
	jobDrivers?: Record<string, JobDriver>;
}
export interface SpecimenPointer {
	specimen: string;
	context: Record<string, string>;
	checkpoint?: string;
	ref: string;
	text?: string;
	depth?: 'deepest';
	pin: PointerPin;
}
export interface SpecimenServer {
	url: string;
	host: string;
	port: number;
	close(): Promise<void>;
}
export type SpecimenTheme = 'light' | 'dark' | 'high-contrast';
export interface StaleCopyEntry {
	file: string;
	pattern: string;
	name: string;
	reason: 'fingerprint';
	tags: string[];
	origin: CopyOrigin;
}
export type StandardDomEvent = 'change' | 'input' | 'submit' | 'reset';
export interface StateClaimRecord {
	kind: 'claim';
	tag: string;
	element: number;
	property: string;
	checked: boolean;
}
export interface StateEventRecord {
	type: string;
	detail: unknown;
}
export interface StateExpectation {
	target: string;
	state: { property?: string; attribute?: string; equals: string | number | boolean | null; };
	timeoutMs?: number;
	id?: string;
}
export type StateRecord = StateWindowRecord | StateClaimRecord;
export interface StateWatch {
	watched: string[];
	properties?: string[];
	controls: string[];
}
export interface StateWindowRecord {
	kind: 'person' | 'script';
	tag: string;
	element: number;
	property: string;
	before: unknown;
	after: unknown;
	assigned?: unknown;
	siblings?: Record<string, { before: unknown; after: unknown; }>;
	events: StateEventRecord[];
	form?: { before: unknown[]; after: unknown[]; };
}
export interface StoredProvisionalAgreement {
	item: string;
	summary: string;
	verdict: 'accept' | 'reject';
	decidedBy: { kind: 'panel'; reviewers: string[]; split: string; };
	evidence: { visual?: string; walk?: string; };
	decisionId?: string;
	withdrawn?: boolean;
}
export interface StoriesSpecifier {
	directory: string;
	files?: string;
	titlePrefix?: string;
}
export interface StoryContext<TArgs = Args> {
	id: string;
	name: string;
	story: string;
	title: string;
	kind: string;
	componentId: string;
	component?: string;
	tags: string[];
	parameters: Record<string, unknown>;
	initialArgs: Partial<TArgs>;
	args: TArgs;
	argTypes: Record<string, unknown>;
	globals: Record<string, any>;
	storyGlobals: Record<string, unknown>;
	loaded: Record<string, unknown>;
	viewMode: 'story';
	abortSignal: AbortSignal;
	canvasElement: HTMLElement;
	step(label: string, play: (context: StoryContext<TArgs>) => unknown): Promise<void> | void;
	context: StoryContext<TArgs>;
}
export interface StoryIdentity {
	name: string;
	tags: string[];
	play: 'unknown' | 'absent' | 'present';
	unresolved: { level: 'meta' | 'story'; field: string; reason: string; }[];
	annotations: { meta: string[]; story: string[]; };
}
export type StoryObj<T = Args> = T extends Meta<infer TArgs> ? unknown extends TArgs ? Story<T> : Story<TArgs> : Story<T>;
export interface StoryOutcome {
	status: 'passed' | 'failed' | 'skipped' | 'excluded';
	play: 'none' | 'ran';
	failures: { category: 'render' | 'play' | 'a11y' | 'settled-a11y' | 'error'; message: string; }[];
	a11y: AxeOutcome;
	settled?: AxeOutcome;
}
export interface StoryRun {
	id: string;
	outcome: StoryOutcome;
	observation: Observation | null;
}
export interface StrippedItem {
	kind: StrippedKind;
	count: number;
	detail?: string;
}
export type StrippedKind = 'script' | 'handler' | 'bound-data' | 'unmanifested-element';
export interface SuggestRequest {
	component?: string;
	pattern?: string;
	gaps?: string[];
	workers?: number;
	timeoutMs?: number;
}
export interface SuggestRun {
	component?: string;
	status: 'unverified';
	file: string;
	source: string;
	entries: { id: string; title: string; module: string; exportName: string; component?: string; patternSetup?: PatternSetupBinding; }[];
	suggestions: { obligation: string; exportName: string; note?: string; placeholder?: boolean; }[];
	skipped: { obligation: string; reason: string; }[];
	elapsedMs: number;
}
export type SuiteCapture = 'failed' | 'none' | 'all';
export interface SuiteFilter {
	ids?: string[];
	file?: string;
	tags?: string[];
	match?: string;
	kind?: ('story' | 'gate' | 'native')[];
	pattern?: string;
}
export interface SuiteRequest {
	filter?: SuiteFilter;
	context?: Partial<SpecimenContext>;
	timeoutMs?: number;
	workers?: number;
	retry?: boolean;
	flakeCap?: number;
	capture?: SuiteCapture;
}
export interface SuiteRun {
	outcome: 'passed' | 'failed' | 'passed-with-flake' | 'failed-after-retry';
	counts: { total: number; passed: number; failed: number; flaky: number; skipped: number; excluded: number; outOfContext: number; };
	retry: { ran: boolean; reason?: string; };
	stories: SuiteStory[];
	workers: number;
	elapsedMs: number;
	sourcesChanged: boolean;
}
export interface SuiteStory {
	id: string;
	file: string;
	title: string;
	name: string;
	flakeId: string;
	status: 'passed' | 'failed' | 'out-of-context' | 'skipped' | 'excluded' | 'flaky';
	attempts: (StoryOutcome | GateOutcome)[];
	observation: Observation | null;
}
export interface SynthesizedGateCase {
	id: string;
	title: string;
	file: string;
	component?: string;
	patternLibrary: string;
	pattern: string;
	setupName: string;
	gateName: string;
	setupEntry: SpecimenEntry;
	setup: PatternSetup;
	gate: PatternGate;
	contexts: ImplementationContexts[];
	events: EventDeclaration[];
	entry: SpecimenEntry;
	copy?: { name: string; };
	remount?: string;
}
export const THEME_TAGS: {
	readonly 'light-only': 'light';
	readonly 'dark-only': 'dark';
	readonly 'high-contrast-only': 'high-contrast';
}
export const TOTAL_TRIPWIRE: 2700000;
export type Target = { selector: string; } | { role: string | string[]; name?: string; nameStartsWith?: string; nameContains?: string; };
export type ThemePreset = (target: ThemeTarget) => unknown;
export interface ThemeReport {
	id: string;
	title: string;
	component?: string;
	status: ThemeStatus;
	declared: ThemeSupport | null;
	frames: { theme: SpecimenTheme; rendered: SpecimenTheme | null; changed: number | null; reason?: string; }[];
	reason?: string;
}
export type ThemeStatus = 'unavailable' | 'declared' | 'follows' | 'pinned' | 'undeclared' | 'contradicted';
export interface ThemeSupport {
	supported: ('light' | 'dark' | 'high-contrast')[];
	basis: 'declared';
	reason?: string;
}
export interface ThemeTarget {
	document: Document;
	root: HTMLElement;
}
export interface ThemesRequest {
	id?: string;
	filter?: SuiteFilter;
	themes?: ('light' | 'dark' | 'high-contrast')[];
	checkpoint?: string;
	context?: Partial<SpecimenContext>;
	threshold?: number;
	timeoutMs?: number;
	workers?: number;
}
export interface ThemesRun {
	themes: ('light' | 'dark' | 'high-contrast')[];
	checkpoint: string;
	threshold: number;
	valid: boolean;
	reports: ThemeReport[];
	counts: Record<ThemeStatus, number> & { total: number; };
	workers: number;
	elapsedMs: number;
}
export interface TokenMap {
	id: string;
	version: string;
	tokens?: Record<string, string>;
	aliases?: Record<string, string>;
}
export const UNIVERSAL_FORBIDDEN_TOOLS: readonly ['dom_query', 'a11y_tree', 'selector', 'eval', 'journal', 'find_by_name'];
export const UNREACHED_PREFIX: 'unreached:';
export const UNSUPPORTED_ANNOTATIONS: readonly ['loaders', 'beforeAll', 'beforeEach', 'afterEach', 'experimental_afterEach', 'mount', 'runStep', 'argsEnhancers', 'argTypesEnhancers', 'renderToCanvas', 'applyDecorators', 'decorateStory'];
export interface UndecidedComparison {
	set: string;
	ids: string[];
}
export interface UnmeasuredEntry {
	area: string;
	reason: string;
	addToMeasure: string;
}
export interface ValidationIssue {
	severity: 'warning' | 'error' | 'deferred';
	code: string;
	message: string;
	suggestion: string;
	id?: string;
	importPath?: string;
	exportName?: string;
	field?: string;
}
export interface ValidationReport {
	valid: boolean;
	scope: 'static';
	checked: number;
	issues: ValidationIssue[];
}
export interface ValidationTarget {
	id?: string;
	file?: string;
}
export interface ValidityExpectation {
	target: string;
	validity: { valid: boolean; };
	timeoutMs?: number;
	id?: string;
}
export const WALKS_DIR: 'walks';
export const WALK_ID_LENGTH: 12;
export const WALK_ID_PATTERN: RegExp;
export interface WaivedKeepEntry {
	id: string;
	reason: string;
}
export interface WalkFinding {
	summary: string;
	evidence: 'observed' | 'hypothesis';
	where: string;
}
export interface WalkJournalEntry {
	command: string;
	recordId?: string;
	mutation?: boolean;
	success: boolean;
	expectedRefusal?: boolean;
	undo?: boolean;
	readOnly?: boolean;
}
export class WalkLimitError extends Error {
	constructor(reason: 'action-cap' | 'timeout', message: string);
	readonly reason: 'action-cap' | 'timeout';
}
export interface WalkPairwiseComparison {
	baselineWalk: string;
	method: 'blind-pairwise-report';
	worse: 'same' | 'baseline' | 'current';
	why: string;
}
export interface WalkPathMetrics {
	done: boolean;
	failed: number;
	repeats: number;
	outside: number;
	deviations: number;
}
export interface WalkUnmeasuredEntry {
	area: string;
	reason: string;
	addToMeasure: string;
}
export interface WriteCaptureSetItem {
	key: string;
	id: string;
	status: 'captured' | 'unavailable';
	observation?: Observation;
	screenshotSource?: string | null;
	reason?: string;
	checkpoint?: string;
	step?: number;
	job?: string;
}
export interface WriteCaptureSetOptions {
	kind: 'job' | 'capture' | 'compare';
	order?: readonly string[];
	context: SpecimenContext;
	checkpoint: { name: string; actionMode: CaptureCheckpoint['actionMode']; baseline: CaptureCheckpoint['baseline']; };
	browser: { name: string; version: string; } | null;
	axe: boolean;
	revision: string | null;
	dirty: boolean | null;
	label?: string;
	entries: readonly WriteCaptureSetItem[];
	skipped: { jobs: number; gates: number; next?: 'specimen-job-run'; gatesNext?: 'specimen-run'; reason?: string; };
}
export function assertWalkTargetAllowed(targetUrl: string, allowedOrigins?: readonly string[]): URL;
export function briefComponents(request: BriefRequest, options: Omit<BriefPackOptions, 'packs'>): Promise<BriefResult>;
export function buildDefaultPatternsPackFiles(): Promise<Map<string, string>>;
export function buildJobCaptureItems(options: { entry: SpecimenEntry; scenario: JobScenario; capturePlan: readonly ResolvedJobCapture[]; driverResult: JobDriverResult; capturedByKey: ReadonlyMap<string, { observation: Observation; screenshotSource: string | null; }>; }): Promise<BuildJobCaptureItemsResult>;
export function buildJobCaptures(scenario: JobScenario, selections: readonly (number | JobCaptureSelection)[]): JobCapturePoint[];
export function buildNoteSubjectFromPoint(point: Point): NoteSubject;
export function buildPoint(input: BuildPointInput): Point;
export function buildSizeDeltas(before: { modules?: readonly BuildModule[]; }, after: { modules?: readonly BuildModule[]; }): BuildSizeDelta[];
export function buildWalkPrompt(options: { persona: PersonaDefinition; job: string; script: string; modality: Modality; appDate?: string; }): string;
export function canonicalJson(value: unknown): string;
export function captureContentHash(observation: Observation): string;
export function captureLabelsPath(root: string): string;
export function captureSetsDir(root: string): string;
export function cardFilePath(root: string, cardId: string): string;
export function cardNotFoundError(cardId: string): SpecimenHostError;
export function cardsDir(root: string): string;
export function checkDecisions(root: string, rawRequest?: DecisionCheckRequest): Promise<DecisionCheckResult>;
export function checkImplementationContexts(effective: SpecimenContext, contextsList: readonly ImplementationContexts[]): string | undefined;
export function checkPage(request: PageCheckRequest, options: PageCheckOptions): Promise<PageCheckResult>;
export function climbElement(hit: Element, root: Element, options?: ClimbOptions): { element: Element; accessible?: { role?: string; name?: string; from: Element; }; };
export function climbObservation(elements: readonly ElementObservation[], ref: string, options?: ClimbOptions): { element: ElementObservation; accessible?: { role?: string; name?: string; from: ElementObservation; }; } | null;
export function climbSelection<T>(hit: ClimbNode<T>, options?: ClimbOptions): ClimbResult<T>;
export function compareWalkReportsBlind(current: PanelWalkResult, baseline: PanelWalkResult, judge?: BlindWalkJudge): WalkPairwiseComparison;
export function composeTokenMaps(maps: readonly TokenMap[]): ComposedTokens;
export function computeCardDigest(card: DesignCardRecord): string;
export function computeCauseHash(cause: DecisionAnswerCause): string;
export function computeChangedFingerprint(cause: DecisionAnswerCause, sortedKeys: readonly string[], beforeManifest: CaptureSetManifest, afterManifest: CaptureSetManifest): string;
export function computeChangedItemId(causeHash: string, sortedKeys: readonly string[], beforeSet: string, afterSet: string): string;
export function computeCheckItemId(specimenKey: string, checkId: string, beforeSet: string, afterSet: string): string;
export function computeInsufficientItemId(specimenKey: string, beforeSet: string, afterSet: string): string;
export function computeJobCoverage(schemas: Iterable<ComponentSchema>, captures: readonly JobCoverageCapture[], waivers?: CoverageWaivers): CoverageReport;
export function computeMembersHash(sortedKeys: readonly string[]): string;
export function computePatternCoverage(options: { config: LoadedConfig; component?: string; pattern?: string; workers: number; timeoutMs?: number; runGate: (id: string, timeoutMs?: number) => Promise<GateRun>; }): Promise<PatternCoverage>;
export function computePatternStatementDigests(pattern: PatternFile): Record<string, string>;
export function computeSetId(input: { kind?: CaptureSetManifest['kind']; order?: readonly string[]; context: SpecimenContext; checkpoint: CaptureSetManifest['checkpoint']; browser: { name: string; version: string; } | null; captureVersion: string; normalizationVersion: string; axe: boolean; captures: readonly { key: string; status: 'captured' | 'unavailable'; hash: string | null; reason?: string; checkpoint?: string; }[]; }): string;
export function computeSingleStatementDigest(pattern: PatternFile, section: PatternStatementSection, statement: PatternStatement | PatternKeepStatement): string;
export function computeSourceDigests(root: string, candidatePaths: readonly string[], overrides?: Readonly<Record<string, string>>): Promise<Record<string, string>>;
export function computeWalkPath(journal: readonly WalkJournalEntry[], expectedSteps: readonly string[], ending: 'done' | 'stopped'): WalkPathMetrics;
export function createModalityToolbox(modality: Modality, executor?: (tool: string, input?: Record<string, unknown>) => Promise<unknown>, requestedTools?: readonly string[], options?: ModalityToolboxOptions): ModalityToolbox;
export function createNoteRecord(input: { id?: string; text: string; subject: NoteSubject; pin?: PointerPin; assignee?: string; }): Note;
export function createSpecimenBench(options: BenchOptions): Promise<SpecimenBench>;
export function decisionFilePath(root: string, id: string): string;
export function decisionRelativePath(id: string): string;
export function decisionsDir(root: string): string;
export function declaredThemes(tags: readonly string[]): ThemeSupport | undefined;
export function defineGuideSource(source: GuideSource): GuideSource;
export function defineJobSource(source: JobSource): JobSource;
export function definePlugin(plugin: SpecimenPlugin): SpecimenPlugin;
export function deterministicKeepWaiverCardId(pattern: string, waiverId: string, reason?: string, epoch?: string): string;
export function diffCaptures(root: string, request: DiffRequest): Promise<ObservationDiff>;
export function diffObservations(left: Observation, right: Observation, options?: DiffOptions): ObservationDiff;
export function diffRecordedDigests(root: string, storedDigests: Record<string, string>): Promise<string[]>;
export function digestPatternText(text: string): string;
export function discardDecision(root: string, rawRequest: DecisionDiscardRequest, options?: DiscardDecisionOptions): Promise<DecisionDiscardResult>;
export function domAccessibleNameOf(element: Element, role?: string | undefined): string | undefined;
export function domClimbNode(element: Element, root: Element): ClimbNode<Element>;
export function domRoleOf(element: Element): string | undefined;
export function effectiveGateContext(gate: PatternGate, requestContext?: Partial<SpecimenContext>): SpecimenContext;
export function elementRef(element: Element, root: Element): string | null;
export function enforceModalityTools(modality: Modality, requestedTools?: readonly string[]): readonly string[];
export function entryKind(entry: SpecimenEntry): CaptureEntryKind;
export function evaluateNoteResolution(note: Note, observation: Observation, slottedParents?: Readonly<Record<string, string>>): NoteResolutionStatus;
export function evaluatePointStaleness(stored: Point, changedFiles: readonly string[], freshObservation: Observation | null, slottedParents?: Readonly<Record<string, string>>): PointCheckResult;
export function evidenceRelativeDir(setId: string): string;
export function evidenceRootDir(root: string): string;
export function evidenceSetDir(root: string, setId: string): string;
export function extractCardUpstreamDigests(patternObj: Record<string, unknown>): Record<string, string>;
export function filterAndPaginateListEntries<T extends SpecimenEntry>(entries: readonly T[], filter?: SpecimenListFilter, localLibrary?: string): { specimens: T[]; next?: string; };
export function finalizeCheckpointsRun(options: FinalizeCheckpointsOptions): Promise<CheckpointsRun>;
export function finalizeJobRun(options: FinalizeJobRunOptions): Promise<JobRun>;
export function finiteValues(type: string | undefined): SchemaValue[] | undefined;
export function formatBuildSizeDeltas(deltas: readonly BuildSizeDelta[], options?: { title?: string; base?: string; limit?: number; }): string;
export function formatPointContext(resolved: SpecimenContext, explicit?: Partial<SpecimenContext>): Record<string, string>;
export function formatPointer(input: FormatPointerInput): string;
export function gateEventDeclarations(gate: PatternGate): EventDeclaration[];
export function generateCardId(): string;
export function generateDecisionId(bytes?: Uint8Array): string;
export function generateNoteId(bytes?: Uint8Array): string;
export function generatePointId(bytes?: Uint8Array): string;
export function generateRunId(): string;
export function generateSampleId(): string;
export function generateWalkId(): string;
export function getDecision(root: string, rawRequest: DecisionGetRequest): Promise<DecisionGetResult>;
export function getDefaultPatternsDir(): string;
export function getDefaultPatternsPackDir(): string;
export function hasBundledDefaultsPack(): boolean;
export function isBuiltinDefaultPatternSource(specifier: string): boolean;
export function isCaptureRef(value: unknown): value is CaptureRef;
export function isDescendantOf(element: Element, ancestor: Element): boolean;
export function isMeaningfulNode<T>(node: ClimbNode<T>): boolean;
export function isObservationUnchanged(previous: Observation, current: Observation): boolean;
export function isValidClockPin(value: string): boolean;
export function isValidElementRef(ref: string): boolean;
export function isValidLabel(label: string): boolean;
export function listDecisions(root: string, rawRequest?: DecisionListRequest): Promise<DecisionListResult>;
export function listDesignCards(root: string, rawRequest?: DesignCardListRequest): Promise<DesignCardListResult>;
export function listEntriesOf(entries: readonly SpecimenEntry[], gateCases?: readonly SynthesizedGateCase[], localLibrary?: string): SpecimenEntry[];
export function listNotes(root: string, rawRequest?: NoteListRequest): Promise<NoteListResult>;
export function loadDefaultPatterns(): Promise<Record<CanonicalDefaultPatternId, PatternFile>>;
export function matchesListKind(entry: SpecimenEntry, kind: NonNullable<SpecimenListFilter['kind']>): boolean;
export function matchesPatternRef(library: string, pattern: string, filterRef: string): boolean;
export function matchesReviewIdFilter(captureKey: string, filterIds: readonly string[]): boolean;
export function matchesSubjectGlob(filePath: string, pattern: string): boolean;
export function nearestComponentTag(node: ClimbNode<ElementObservation>, entryComponent?: string): string | undefined;
export function nearestSpecimenIds(missing: string, known: readonly string[], limit?: number): string[];
export function nodeAccessible<T>(node: ClimbNode<T>): { role?: string; name?: string; from: ClimbNode<T>; } | undefined;
export function normalizeDom(raw: string): string;
export function normalizePointContextInput(input: PointContextInput | Record<string, string> | undefined, source?: 'pointer' | 'request'): Partial<SpecimenContext>;
export function normalizeSpecifier(entry: string | StoriesSpecifier, base: string): Required<StoriesSpecifier>;
export function noteError(code: string, message: string, suggestion: string, details?: Record<string, unknown>): SpecimenHostError;
export function observationClimbTree(elements: readonly ElementObservation[], slottedParents?: Readonly<Record<string, string>>): Map<string, ClimbNode<ElementObservation>>;
export function panelCalibrationFilePath(root: string, sampleId: string): string;
export function panelCalibrationsDir(root: string): string;
export function panelRunFilePath(root: string, runId: string): string;
export function panelRunsDir(root: string): string;
export function parentOrHost(element: Element): Element | null;
export function parseJobScenarioWithSources(sources: readonly JobSource[], options: { root: string; base: string; entry: SpecimenEntry; }): Promise<JobScenario>;
export function parsePatternFilter(ref: string): { library?: string; pattern: string; };
export function parsePointer(uri: string): SpecimenPointer;
export function parseWalkEnding(transcript: string): ParsedWalkEnding;
export function patternContentDigest(pattern: PatternFile): string;
export function pointError(code: string, message: string, suggestion: string, details?: Record<string, unknown>): SpecimenHostError;
export function readA11yFromSet(root: string, request: A11yRequest & { set: string; }): Promise<A11yRun>;
export function readAllCards(root: string): Promise<DesignCardRecord[]>;
export function readAllDecisions(root: string): Promise<DecisionRecord[]>;
export function readAllNoteFiles(root: string): Promise<Note[]>;
export function readAllPanelRuns(root: string): Promise<PanelReviewRunRecord[]>;
export function readAllReleases(root: string): Promise<DesignReleaseManifest[]>;
export function readCaptureSetManifest(root: string, ref: string): Promise<CaptureSetManifest>;
export function readCardRecord(root: string, cardId: string): Promise<DesignCardRecord>;
export function readComparePageData(root: string, ref: string): Promise<ComparePageData>;
export function readDecisionEvidenceManifest(root: string, setId: string): Promise<DecisionEvidenceManifest | null>;
export function readDecisionRecord(root: string, id: string): Promise<DecisionRecord>;
export function readJobCoverageFromSet(config: LoadedConfig, request: CoverageRequest & { obligations: typeof JOBS_COVERAGE_OBLIGATIONS; captures: string; }): Promise<CoverageRun>;
export function readManifest(value: unknown): Map<string, ComponentSchema>;
export function readNoteFile(root: string, id: string): Promise<Note>;
export function readObservationFromSet(root: string, ref: { id: string; set: string; checkpoint?: string; }): Promise<Observation>;
export function readPointFile(root: string, id: string): Promise<Point>;
export function readReleaseManifest(root: string, release: string): Promise<DesignReleaseManifest | undefined>;
export function readReviewPageData(root: string, rawRequest: ReviewRequest): Promise<ReviewPageData>;
export function readSetCapture(root: string, ref: CaptureRef): Promise<Observation>;
export function readWalkRecord(root: string, walkId: string): Promise<PanelWalkRecord | undefined>;
export function recordDecision(root: string, rawRequest: DecisionRecordRequest, options?: RecordDecisionOptions): Promise<DecisionRecordResult>;
export function recordDesignRelease(root: string, rawRequest: DesignReleaseRequest, options?: RecordDesignReleaseOptions): Promise<DesignReleaseResult>;
export function releaseFilePath(root: string, release: string): string;
export function releaseRelativePath(release: string): string;
export function releasesDir(root: string): string;
export function renderCardsPageHtml(initialCards?: readonly DesignCardSummary[]): string;
export function renderComparePageHtml(): string;
export function renderReviewPageHtml(): string;
export function reopenNote(root: string, rawRequest: NoteReopenRequest): Promise<NoteResult>;
export function requireNoteReason(reason: string | undefined, action: string): string;
export function requireNoteText(text: string): string;
export function resolveCaptureSetId(root: string, ref: string): Promise<string>;
export function resolveDefaultsVersion(configured?: string): string;
export function resolveElementRef(root: Element, ref: string): Element | null;
export function resolveJobCapturePlan(entry: SpecimenEntry, scenario: JobScenario): ResolvedJobCapture[];
export function resolveNotes(root: string, rawRequest: NoteResolveRequest): Promise<NoteResolveResult>;
export function resolvePatternTarget(patterns: LoadedPatterns | undefined, localLibrary: string | undefined, root: string, ref: { library?: string; pattern: string; }): ResolvedPatternTarget | undefined;
export function resolvePinnedBaseline(pin?: JobPin): PinnedBaseline;
export function resolvePointMove(elements: readonly ElementObservation[], currentRef: string, to: PointMoveDirection, index?: number, slottedParents?: Readonly<Record<string, string>>): { target: ClimbNode<ElementObservation>; accessible?: { role?: string; name?: string; from: ElementObservation; }; };
export function resolveReviewItemFromSets(root: string, item: string, currentChoices: readonly ChoiceDecisionRecord[]): Promise<ResolvedReviewItem>;
export function resolveUpstreamPattern(config: LoadedConfig, library: string, pattern: string, upstreamVersion?: string): Promise<ResolvedUpstreamPattern>;
export function restoreDecision(root: string, rawRequest: DecisionRestoreRequest, options?: RestoreDecisionOptions): Promise<DecisionRestoreResult>;
export function runCaptureSet(host: CaptureSetHost, request?: CaptureSetRequest): Promise<CaptureSetRun>;
export function runCompare(host: CaptureSetHost, rawRequest: CompareRequest): Promise<CompareRun>;
export function runDesignObserve(configOrRoot: LoadedConfig | string, rawRequest: DesignObserveRequest): Promise<DesignObserveResult>;
export function runDesignStates(config: LoadedConfig, rawRequest?: DesignStatesRequest): Promise<DesignStatesResult>;
export function runPanelCalibrate(root: string, rawRequest: PanelCalibrateRequest, options?: RunPanelCalibrateOptions): Promise<PanelCalibrateResult>;
export function runPanelReview(config: LoadedConfig, rawRequest: PanelReviewRequest, options?: RunPanelReviewOptions): Promise<PanelReviewResult>;
export function runPanelWalk(config: LoadedConfig, rawRequest: PanelWalkRequest, options?: RunPanelWalkOptions): Promise<PanelWalkResult>;
export function runPatternCompare(config: LoadedConfig, rawRequest?: PatternCompareRequest): Promise<PatternCompareResult>;
export function runPatternFork(config: LoadedConfig, rawRequest: PatternForkRequest): Promise<PatternForkResult>;
export function runPatternMerge(config: LoadedConfig, rawRequest: PatternMergeRequest): Promise<PatternMergeResult>;
export function runReview(root: string, rawRequest: ReviewRequest): Promise<ReviewResult>;
export function selectCaptureEntries(entries: readonly SpecimenEntry[], request: CaptureSetRequest, root: string, options?: { includeJobs?: boolean; localLibrary?: string; }): { selected: SpecimenEntry[]; skipped: CaptureSetRun['skipped']; };
export function selectCompareEntries(entries: readonly SpecimenEntry[], request: CompareRequest, context: SpecimenContext): SpecimenEntry[];
export function serveSpecimens(options: ServeOptions): Promise<SpecimenServer>;
export function slugifyStepDescription(description: string, fallbackStep?: number): string;
export function specimenDataDir(root: string): string;
export function specimenNotFoundError(id: string, knownIds: readonly string[]): SpecimenHostError;
export function summarizeCaptureAxe(axe: Observation['channels']['a11y']['axe']): CaptureSetEntryAxe | null;
export function synthesizeGateCases(options: { root: string; entries: readonly SpecimenEntry[]; patterns: LoadedPatterns | undefined; guides: LoadedGuides | undefined; localLibrary?: string; }): SynthesizedGateCase[];
export function themeAvailabilityReason(entry: SpecimenEntry, theme: SpecimenTheme): string | null;
export function updateCaptureSetLabel(root: string, label: string, setId: string): Promise<void>;
export function validateJobEntries(entries: readonly SpecimenEntry[], sources: readonly JobSource[], root: string, base: string, target?: ValidationTarget, options?: { hasPlugins?: boolean; }): Promise<JobValidationResult>;
export function walksDir(root: string): string;
export function withJobValidation(report: ValidationReport, jobValidation: JobValidationResult | undefined, target?: ValidationTarget, root?: string): ValidationReport;
export function withNoteLock<T>(root: string, id: string, fn: () => Promise<T>): Promise<T>;
export function writeCaptureSet(root: string, options: WriteCaptureSetOptions): Promise<{ manifest: CaptureSetManifest; run: CaptureSetRun; }>;
export function writeCardRecord(root: string, record: DesignCardRecord): Promise<string>;
export function writeDecisionEvidence(root: string, manifest: CaptureSetManifest, orderedKeys?: readonly string[]): Promise<{ ref: { set: string; dir: string; }; manifest: DecisionEvidenceManifest; }>;
export function writeNoteFile(root: string, note: Note): Promise<string>;
export function writePointFile(root: string, point: Point): Promise<string>;
export function writeWalkRecord(root: string, record: PanelWalkRecord): Promise<string>;
```

## `./defaults`

```ts
export function buildDefaultPatternsPackFiles(): Promise<Map<string, string>>;
export function getDefaultPatternsDir(): string;
export function getDefaultPatternsPackDir(): string;
export function hasBundledDefaultsPack(): boolean;
export function isBuiltinDefaultPatternSource(specifier: string): boolean;
export function loadDefaultPatterns(): Promise<Record<CanonicalDefaultPatternId, PatternFile>>;
export function patternContentDigest(pattern: PatternFile): string;
export function resolveDefaultsVersion(configured?: string): string;
```

## `./evidence`

```ts
export function claim(target: Element, obligation: string, expectation: string): void;
export function claim(target: Element, obligation: string, expectation: string, check: () => unknown): Promise<void>;
export function person(element: Element, property: string, act: () => unknown): Promise<void>;
export function script(element: Element, property: string, value: unknown): Promise<void>;
```

## `./guide/*.schema.json`

File: `./schema/guide/*.schema.json`

## `./pack`

```ts
export const IDENTIFIER_INVALID: 'pack-identifier-invalid';
export const PACK_FORMAT_VERSION: 2;
export const PACK_PATTERNS: {
	readonly library: RegExp;
	readonly tag: RegExp;
	readonly prefix: RegExp;
	readonly element: RegExp;
	readonly id: RegExp;
	readonly version: RegExp;
	readonly digest: RegExp;
	readonly revision: RegExp;
	readonly package: RegExp;
	readonly specifier: RegExp;
	readonly story: RegExp;
	readonly attribute: RegExp;
	readonly property: RegExp;
	readonly slot: RegExp;
	readonly event: RegExp;
	readonly command: RegExp;
	readonly cssProperty: RegExp;
	readonly state: RegExp;
	readonly role: RegExp;
	readonly axeRule: RegExp;
	readonly pattern: RegExp;
	readonly qualifiedPattern: RegExp;
	readonly copyName: RegExp;
	readonly setup: RegExp;
	readonly gate: RegExp;
	readonly alias: RegExp;
	readonly facetKey: RegExp;
	readonly facetValue: RegExp;
	readonly stepId: RegExp;
}
export const PACK_TEXT_LIMITS: {
	readonly summary: 160;
	readonly statement: 240;
	readonly title: 80;
	readonly value: 200;
	readonly detail: 8000;
	readonly example: 4000;
	readonly copyHtml: 16000;
	readonly copyCss: 8000;
}
export type PackBasis = 'observed' | 'declared' | 'verified' | 'authored';
export interface PackCheck {
	valid: boolean;
	libraries: string[];
	problems: PackProblem[];
}
export type PackComponent = {
	tag: string;
	status: 'deprecated' | 'stable' | 'preview';
	api: { attributes: { name: string; basis: 'observed' | 'declared' | 'verified'; property?: string | undefined; type?: string | undefined; description?: string | undefined; values?: { value: string | number | boolean | null; basis: 'observed' | 'declared' | 'verified'; }[] | undefined; default?: string | number | boolean | null | undefined; rules?: string[] | undefined; }[]; slots: { name: string; basis: 'observed' | 'declared' | 'verified'; description?: string | undefined; accepts?: string[] | undefined; }[]; events: { name: string; basis: 'observed' | 'declared' | 'verified'; description?: string | undefined; detail?: string | undefined; }[]; commands: { name: string; basis: 'observed' | 'declared' | 'verified'; description?: string | undefined; }[]; cssProperties: { name: string; basis: 'observed' | 'declared' | 'verified'; description?: string | undefined; default?: string | undefined; }[]; form?: { associated: boolean; basis: 'observed' | 'declared' | 'verified'; } | undefined; };
	a11y: { role: { state: string; role: string; basis: 'observed' | 'authored'; name?: string | undefined; }[]; statements: { id: string; text: string; basis: 'verified' | 'authored'; }[]; axe?: { violations: number; exceptions: string[]; basis: 'observed'; } | undefined; };
	usage: { id: string; text: string; basis: 'verified' | 'authored'; }[];
	rules: string[];
	examples: { from: string; html: string; basis: 'observed'; }[];
	gaps: { kind: 'usage' | 'summary' | 'role' | 'a11y-statement' | 'example' | 'unobserved'; section?: 'events' | 'attributes' | 'slots' | 'commands' | 'cssProperties' | undefined; name?: string | undefined; }[];
	format: 2;
	patterns?: { library: string; pattern: string; keep: { id: string; basis: 'verified' | 'out-of-context' | 'ungated'; reason?: string | undefined; }[]; contexts?: { reason: string; viewport?: { minWidth?: number | undefined; maxWidth?: number | undefined; minHeight?: number | undefined; maxHeight?: number | undefined; } | undefined; themes?: ('light' | 'dark' | 'high-contrast')[] | undefined; } | undefined; }[] | undefined;
	summary?: string | undefined;
	replacedBy?: string | undefined;
	import?: string | undefined;
	detail?: string | undefined;
	themes?: { supported: ('light' | 'dark' | 'high-contrast')[]; basis: 'observed' | 'declared'; reason?: string | undefined; } | undefined;
}
export type PackComponentPattern = {
	library: string;
	pattern: string;
	keep: { id: string; basis: 'verified' | 'out-of-context' | 'ungated'; reason?: string | undefined; }[];
	contexts?: { reason: string; viewport?: { minWidth?: number | undefined; maxWidth?: number | undefined; minHeight?: number | undefined; maxHeight?: number | undefined; } | undefined; themes?: ('light' | 'dark' | 'high-contrast')[] | undefined; } | undefined;
}
export type PackComponentV1 = {
	tag: string;
	status: 'deprecated' | 'stable' | 'preview';
	api: { attributes: { name: string; basis: 'observed' | 'declared' | 'verified'; property?: string | undefined; type?: string | undefined; description?: string | undefined; values?: { value: string | number | boolean | null; basis: 'observed' | 'declared' | 'verified'; }[] | undefined; default?: string | number | boolean | null | undefined; rules?: string[] | undefined; }[]; slots: { name: string; basis: 'observed' | 'declared' | 'verified'; description?: string | undefined; accepts?: string[] | undefined; }[]; events: { name: string; basis: 'observed' | 'declared' | 'verified'; description?: string | undefined; detail?: string | undefined; }[]; commands: { name: string; basis: 'observed' | 'declared' | 'verified'; description?: string | undefined; }[]; cssProperties: { name: string; basis: 'observed' | 'declared' | 'verified'; description?: string | undefined; default?: string | undefined; }[]; form?: { associated: boolean; basis: 'observed' | 'declared' | 'verified'; } | undefined; };
	a11y: { role: { state: string; role: string; basis: 'observed' | 'authored'; name?: string | undefined; }[]; statements: { id: string; text: string; basis: 'verified' | 'authored'; }[]; axe?: { violations: number; exceptions: string[]; basis: 'observed'; } | undefined; };
	usage: { id: string; text: string; basis: 'verified' | 'authored'; }[];
	rules: string[];
	examples: { from: string; html: string; basis: 'observed'; }[];
	gaps: { kind: 'usage' | 'summary' | 'role' | 'a11y-statement' | 'example' | 'unobserved'; section?: 'events' | 'attributes' | 'slots' | 'commands' | 'cssProperties' | undefined; name?: string | undefined; }[];
	format: 1;
	summary?: string | undefined;
	replacedBy?: string | undefined;
	import?: string | undefined;
	detail?: string | undefined;
	themes?: { supported: ('light' | 'dark' | 'high-contrast')[]; basis: 'observed' | 'declared'; reason?: string | undefined; } | undefined;
}
export type PackCopy = {
	format: 2;
	pattern: string;
	name: string;
	status: 'deprecated' | 'stable' | 'preview';
	html: string;
	css: string;
	dependencies: string[];
	tokens: string[];
	revision: string;
	fingerprint: string;
	origin: { id: string; checkpoint?: string | undefined; };
	keep: { id: string; basis: 'verified' | 'out-of-context' | 'ungated'; reason?: string | undefined; }[];
	approvalStatus?: 'proposed' | 'approved' | 'deprecated' | undefined;
	replacedBy?: string | undefined;
	themeStylesheet?: string | undefined;
	setup?: string | undefined;
	contexts?: { reason: string; viewport?: { minWidth?: number | undefined; maxWidth?: number | undefined; minHeight?: number | undefined; maxHeight?: number | undefined; } | undefined; themes?: ('light' | 'dark' | 'high-contrast')[] | undefined; } | undefined;
	changeNote?: string | undefined;
}
export type PackFiles = ReadonlyMap<string, Uint8Array<ArrayBufferLike>>;
export type PackForm = 'committed' | 'exported';
export type PackKeepBasis = {
	id: string;
	basis: 'verified' | 'out-of-context' | 'ungated';
	reason?: string | undefined;
}
export type PackLibrary = {
	patterns: { pattern: string; status: 'deprecated' | 'stable' | 'preview'; scope: 'control' | 'composition'; facets: Record<string, string[]>; digest: string; summary?: string | undefined; approvalStatus?: 'proposed' | 'approved' | 'deprecated' | undefined; replacedBy?: string | undefined; }[];
	copies: { pattern: string; name: string; status: 'deprecated' | 'stable' | 'preview'; revision: string; fingerprint: string; digest: string; approvalStatus?: 'proposed' | 'approved' | 'deprecated' | undefined; replacedBy?: string | undefined; }[];
	library: string;
	title: string;
	package: { name: string; version: string; };
	prefix: string;
	digest: string;
	rules: string;
	components: { tag: string; status: 'deprecated' | 'stable' | 'preview'; digest: string; summary?: string | undefined; }[];
	format: 2;
	patternBindings?: Record<string, string> | undefined;
	revision?: string | undefined;
}
export type PackLibraryV1 = {
	library: string;
	title: string;
	package: { name: string; version: string; };
	prefix: string;
	digest: string;
	rules: string;
	components: { tag: string; status: 'deprecated' | 'stable' | 'preview'; digest: string; summary?: string | undefined; }[];
	format: 1;
	revision?: string | undefined;
}
export type PackPattern = {
	format: 2;
	pattern: string;
	status: 'deprecated' | 'stable' | 'preview';
	scope: 'control' | 'composition';
	facets: Record<string, string[]>;
	useWhen: { id: string; text: string; approvalStatus?: 'proposed' | 'approved' | 'deprecated' | undefined; }[];
	avoidWhen: { id: string; text: string; approvalStatus?: 'proposed' | 'approved' | 'deprecated' | undefined; }[];
	keep: { id: string; text: string; gate?: string | undefined; approvalStatus?: 'proposed' | 'approved' | 'deprecated' | undefined; }[];
	customize: { id: string; text: string; approvalStatus?: 'proposed' | 'approved' | 'deprecated' | undefined; }[];
	setups: Record<string, { text: string; targets: Record<string, { role: string | string[]; name?: string | undefined; nameStartsWith?: string | undefined; nameContains?: string | undefined; }>; }>;
	gates: Record<string, { setup: string; scenario: ({ id: string; action: { click: string; } | { focus: string; } | { hover: string; } | { fill: string; value: string; } | { press: string; target?: string | undefined; }; } | { id: string; expect: { event: 'change' | 'input' | 'submit' | 'reset'; since: string; target?: string | undefined; timeoutMs?: number | undefined; absent?: boolean | undefined; } | { target: string; form: { name: string; value: string | null; }; timeoutMs?: number | undefined; } | { target: string; validity: { valid: boolean; }; timeoutMs?: number | undefined; } | { target: string; a11y: { role?: string | string[] | undefined; name?: string | undefined; nameNonEmpty?: boolean | undefined; nameContains?: string | undefined; expanded?: boolean | undefined; selected?: boolean | undefined; checked?: boolean | 'mixed' | undefined; pressed?: boolean | 'mixed' | undefined; disabled?: boolean | undefined; invalid?: boolean | 'grammar' | 'spelling' | undefined; readonly?: boolean | undefined; required?: boolean | undefined; level?: number | undefined; }; timeoutMs?: number | undefined; } | { target: string; focus: boolean; timeoutMs?: number | undefined; } | { target: string; layout: { minHeight?: number | undefined; minWidth?: number | undefined; noOverflow?: boolean | undefined; noOuterMargin?: boolean | undefined; }; timeoutMs?: number | undefined; }; })[]; context?: { viewport?: { width: number; height: number; } | undefined; container?: { width: number; height?: number | undefined; } | undefined; theme?: 'light' | 'dark' | 'high-contrast' | undefined; locale?: string | undefined; reducedMotion?: 'no-preference' | 'reduce' | undefined; motion?: 'natural' | 'settled' | undefined; } | undefined; }>;
	implementations: ({ kind: 'component'; tag: string; linkage: 'instance'; } | { kind: 'copy'; name: string; linkage: 'copy'; })[];
	summary?: string | undefined;
	approvalStatus?: 'proposed' | 'approved' | 'deprecated' | undefined;
	derivedFrom?: { library: string; pattern: string; version: string; revision: string; statements: Record<string, string>; declined?: Record<string, string> | undefined; } | undefined;
	waivedKeep?: { id: string; reason: string; }[] | undefined;
	replacedBy?: string | undefined;
}
export interface PackProblem {
	code: PackProblemCode;
	path: string;
	at?: string;
	message: string;
}
export type PackProblemCode = 'LAYOUT_INVALID' | 'JSON_INVALID' | 'FORMAT_UNSUPPORTED' | 'SCHEMA_INVALID' | 'IDENTIFIER_INVALID' | 'TEXT_TOO_LONG' | 'TEXT_INVALID' | 'NOT_CANONICAL' | 'DUPLICATE_ID' | 'RULE_UNKNOWN' | 'TAG_UNKNOWN' | 'TAG_MISMATCH' | 'LIBRARY_MISMATCH' | 'PREFIX_MISMATCH' | 'CATALOG_MISMATCH' | 'DIGEST_MISMATCH' | 'PATTERN_MISMATCH' | 'COPY_MISMATCH' | 'PATTERN_UNKNOWN' | 'COPY_UNKNOWN';
export type PackRules = {
	library: string;
	rules: { id: string; text: string; appliesTo: { tags?: string[] | undefined; attributes?: string[] | undefined; }; basis: 'verified' | 'authored'; }[];
	format: 2;
}
export type PackRulesV1 = {
	library: string;
	rules: { id: string; text: string; appliesTo: { tags?: string[] | undefined; attributes?: string[] | undefined; }; basis: 'verified' | 'authored'; }[];
	format: 1;
}
export interface PackStamp {
	title: string;
	package: { name: string; version: string; };
	prefix: string;
	revision?: string;
	patternBindings?: Record<string, string>;
}
export const SUPPORTED_PACK_FORMAT_VERSIONS: readonly [1, 2];
export const TEXT_INVALID: 'pack-text-invalid';
export const TEXT_TOO_LONG: 'pack-text-too-long';
export const basisSchema: z.ZodEnum<{ observed: 'observed'; declared: 'declared'; verified: 'verified'; authored: 'authored'; }>;
export function canonicalJson(value: unknown): string;
export function checkPack(files: PackFiles, options: { form: PackForm; }): PackCheck;
export const packAppliesToSchema: z.ZodObject<{ tags: z.ZodOptional<z.ZodArray<z.ZodString>>; attributes: z.ZodOptional<z.ZodArray<z.ZodString>>; }, z.core.$strict>;
export function packCatalog(files: PackFiles, library: string, stamp: PackStamp): string;
export const packComponentPatternSchema: z.ZodObject<{ library: z.ZodString; pattern: z.ZodString; contexts: z.ZodOptional<z.ZodObject<{ viewport: z.ZodOptional<z.ZodObject<{ minWidth: z.ZodOptional<z.ZodNumber>; maxWidth: z.ZodOptional<z.ZodNumber>; minHeight: z.ZodOptional<z.ZodNumber>; maxHeight: z.ZodOptional<z.ZodNumber>; }, z.core.$strict>>; themes: z.ZodOptional<z.ZodArray<z.ZodEnum<{ light: 'light'; dark: 'dark'; "high-contrast": 'high-contrast'; }>>>; reason: z.ZodString; }, z.core.$strict>>; keep: z.ZodArray<z.ZodObject<{ id: z.ZodString; basis: z.ZodEnum<{ verified: 'verified'; "out-of-context": 'out-of-context'; ungated: 'ungated'; }>; reason: z.ZodOptional<z.ZodString>; }, z.core.$strict>>; }, z.core.$strict>;
export const packComponentSchema: z.ZodObject<{ patterns: z.ZodOptional<z.ZodArray<z.ZodObject<{ library: z.ZodString; pattern: z.ZodString; contexts: z.ZodOptional<z.ZodObject<{ viewport: z.ZodOptional<z.ZodObject<{ minWidth: z.ZodOptional<z.ZodNumber>; maxWidth: z.ZodOptional<z.ZodNumber>; minHeight: z.ZodOptional<z.ZodNumber>; maxHeight: z.ZodOptional<z.ZodNumber>; }, z.core.$strict>>; themes: z.ZodOptional<z.ZodArray<z.ZodEnum<{ light: 'light'; dark: 'dark'; "high-contrast": 'high-contrast'; }>>>; reason: z.ZodString; }, z.core.$strict>>; keep: z.ZodArray<z.ZodObject<{ id: z.ZodString; basis: z.ZodEnum<{ verified: 'verified'; "out-of-context": 'out-of-context'; ungated: 'ungated'; }>; reason: z.ZodOptional<z.ZodString>; }, z.core.$strict>>; }, z.core.$strict>>>; tag: z.ZodString; summary: z.ZodOptional<z.ZodString>; status: z.ZodEnum<{ deprecated: 'deprecated'; stable: 'stable'; preview: 'preview'; }>; replacedBy: z.ZodOptional<z.ZodString>; import: z.ZodOptional<z.ZodString>; api: z.ZodObject<{ attributes: z.ZodArray<z.ZodObject<{ name: z.ZodString; property: z.ZodOptional<z.ZodString>; type: z.ZodOptional<z.ZodString>; description: z.ZodOptional<z.ZodString>; values: z.ZodOptional<z.ZodArray<z.ZodObject<{ value: z.ZodUnion<readonly [z.ZodString, z.ZodNumber, z.ZodBoolean, z.ZodNull]>; basis: z.ZodEnum<{ observed: 'observed'; declared: 'declared'; verified: 'verified'; }>; }, z.core.$strict>>>; default: z.ZodOptional<z.ZodUnion<readonly [z.ZodString, z.ZodNumber, z.ZodBoolean, z.ZodNull]>>; rules: z.ZodOptional<z.ZodArray<z.ZodString>>; basis: z.ZodEnum<{ observed: 'observed'; declared: 'declared'; verified: 'verified'; }>; }, z.core.$strict>>; slots: z.ZodArray<z.ZodObject<{ name: z.ZodString; description: z.ZodOptional<z.ZodString>; accepts: z.ZodOptional<z.ZodArray<z.ZodString>>; basis: z.ZodEnum<{ observed: 'observed'; declared: 'declared'; verified: 'verified'; }>; }, z.core.$strict>>; events: z.ZodArray<z.ZodObject<{ name: z.ZodString; description: z.ZodOptional<z.ZodString>; detail: z.ZodOptional<z.ZodString>; basis: z.ZodEnum<{ observed: 'observed'; declared: 'declared'; verified: 'verified'; }>; }, z.core.$strict>>; commands: z.ZodArray<z.ZodObject<{ name: z.ZodString; description: z.ZodOptional<z.ZodString>; basis: z.ZodEnum<{ observed: 'observed'; declared: 'declared'; verified: 'verified'; }>; }, z.core.$strict>>; cssProperties: z.ZodArray<z.ZodObject<{ name: z.ZodString; description: z.ZodOptional<z.ZodString>; default: z.ZodOptional<z.ZodString>; basis: z.ZodEnum<{ observed: 'observed'; declared: 'declared'; verified: 'verified'; }>; }, z.core.$strict>>; form: z.ZodOptional<z.ZodObject<{ associated: z.ZodBoolean; basis: z.ZodEnum<{ observed: 'observed'; declared: 'declared'; verified: 'verified'; }>; }, z.core.$strict>>; }, z.core.$strict>; a11y: z.ZodObject<{ role: z.ZodArray<z.ZodObject<{ state: z.ZodString; role: z.ZodString; name: z.ZodOptional<z.ZodString>; basis: z.ZodEnum<{ observed: 'observed'; authored: 'authored'; }>; }, z.core.$strict>>; statements: z.ZodArray<z.ZodObject<{ id: z.ZodString; text: z.ZodString; basis: z.ZodEnum<{ verified: 'verified'; authored: 'authored'; }>; }, z.core.$strict>>; axe: z.ZodOptional<z.ZodObject<{ violations: z.ZodNumber; exceptions: z.ZodArray<z.ZodString>; basis: z.ZodLiteral<'observed'>; }, z.core.$strict>>; }, z.core.$strict>; usage: z.ZodArray<z.ZodObject<{ id: z.ZodString; text: z.ZodString; basis: z.ZodEnum<{ verified: 'verified'; authored: 'authored'; }>; }, z.core.$strict>>; rules: z.ZodArray<z.ZodString>; examples: z.ZodArray<z.ZodObject<{ from: z.ZodString; html: z.ZodString; basis: z.ZodLiteral<'observed'>; }, z.core.$strict>>; detail: z.ZodOptional<z.ZodString>; gaps: z.ZodArray<z.ZodObject<{ kind: z.ZodEnum<{ usage: 'usage'; summary: 'summary'; role: 'role'; "a11y-statement": 'a11y-statement'; example: 'example'; unobserved: 'unobserved'; }>; section: z.ZodOptional<z.ZodEnum<{ events: 'events'; attributes: 'attributes'; slots: 'slots'; commands: 'commands'; cssProperties: 'cssProperties'; }>>; name: z.ZodOptional<z.ZodString>; }, z.core.$strict>>; themes: z.ZodOptional<z.ZodObject<{ supported: z.ZodArray<z.ZodEnum<{ light: 'light'; dark: 'dark'; "high-contrast": 'high-contrast'; }>>; basis: z.ZodEnum<{ observed: 'observed'; declared: 'declared'; }>; reason: z.ZodOptional<z.ZodString>; }, z.core.$strict>>; format: z.ZodLiteral<2>; }, z.core.$strict>;
export const packComponentV1Schema: z.ZodObject<{ tag: z.ZodString; summary: z.ZodOptional<z.ZodString>; status: z.ZodEnum<{ deprecated: 'deprecated'; stable: 'stable'; preview: 'preview'; }>; replacedBy: z.ZodOptional<z.ZodString>; import: z.ZodOptional<z.ZodString>; api: z.ZodObject<{ attributes: z.ZodArray<z.ZodObject<{ name: z.ZodString; property: z.ZodOptional<z.ZodString>; type: z.ZodOptional<z.ZodString>; description: z.ZodOptional<z.ZodString>; values: z.ZodOptional<z.ZodArray<z.ZodObject<{ value: z.ZodUnion<readonly [z.ZodString, z.ZodNumber, z.ZodBoolean, z.ZodNull]>; basis: z.ZodEnum<{ observed: 'observed'; declared: 'declared'; verified: 'verified'; }>; }, z.core.$strict>>>; default: z.ZodOptional<z.ZodUnion<readonly [z.ZodString, z.ZodNumber, z.ZodBoolean, z.ZodNull]>>; rules: z.ZodOptional<z.ZodArray<z.ZodString>>; basis: z.ZodEnum<{ observed: 'observed'; declared: 'declared'; verified: 'verified'; }>; }, z.core.$strict>>; slots: z.ZodArray<z.ZodObject<{ name: z.ZodString; description: z.ZodOptional<z.ZodString>; accepts: z.ZodOptional<z.ZodArray<z.ZodString>>; basis: z.ZodEnum<{ observed: 'observed'; declared: 'declared'; verified: 'verified'; }>; }, z.core.$strict>>; events: z.ZodArray<z.ZodObject<{ name: z.ZodString; description: z.ZodOptional<z.ZodString>; detail: z.ZodOptional<z.ZodString>; basis: z.ZodEnum<{ observed: 'observed'; declared: 'declared'; verified: 'verified'; }>; }, z.core.$strict>>; commands: z.ZodArray<z.ZodObject<{ name: z.ZodString; description: z.ZodOptional<z.ZodString>; basis: z.ZodEnum<{ observed: 'observed'; declared: 'declared'; verified: 'verified'; }>; }, z.core.$strict>>; cssProperties: z.ZodArray<z.ZodObject<{ name: z.ZodString; description: z.ZodOptional<z.ZodString>; default: z.ZodOptional<z.ZodString>; basis: z.ZodEnum<{ observed: 'observed'; declared: 'declared'; verified: 'verified'; }>; }, z.core.$strict>>; form: z.ZodOptional<z.ZodObject<{ associated: z.ZodBoolean; basis: z.ZodEnum<{ observed: 'observed'; declared: 'declared'; verified: 'verified'; }>; }, z.core.$strict>>; }, z.core.$strict>; a11y: z.ZodObject<{ role: z.ZodArray<z.ZodObject<{ state: z.ZodString; role: z.ZodString; name: z.ZodOptional<z.ZodString>; basis: z.ZodEnum<{ observed: 'observed'; authored: 'authored'; }>; }, z.core.$strict>>; statements: z.ZodArray<z.ZodObject<{ id: z.ZodString; text: z.ZodString; basis: z.ZodEnum<{ verified: 'verified'; authored: 'authored'; }>; }, z.core.$strict>>; axe: z.ZodOptional<z.ZodObject<{ violations: z.ZodNumber; exceptions: z.ZodArray<z.ZodString>; basis: z.ZodLiteral<'observed'>; }, z.core.$strict>>; }, z.core.$strict>; usage: z.ZodArray<z.ZodObject<{ id: z.ZodString; text: z.ZodString; basis: z.ZodEnum<{ verified: 'verified'; authored: 'authored'; }>; }, z.core.$strict>>; rules: z.ZodArray<z.ZodString>; examples: z.ZodArray<z.ZodObject<{ from: z.ZodString; html: z.ZodString; basis: z.ZodLiteral<'observed'>; }, z.core.$strict>>; detail: z.ZodOptional<z.ZodString>; gaps: z.ZodArray<z.ZodObject<{ kind: z.ZodEnum<{ usage: 'usage'; summary: 'summary'; role: 'role'; "a11y-statement": 'a11y-statement'; example: 'example'; unobserved: 'unobserved'; }>; section: z.ZodOptional<z.ZodEnum<{ events: 'events'; attributes: 'attributes'; slots: 'slots'; commands: 'commands'; cssProperties: 'cssProperties'; }>>; name: z.ZodOptional<z.ZodString>; }, z.core.$strict>>; themes: z.ZodOptional<z.ZodObject<{ supported: z.ZodArray<z.ZodEnum<{ light: 'light'; dark: 'dark'; "high-contrast": 'high-contrast'; }>>; basis: z.ZodEnum<{ observed: 'observed'; declared: 'declared'; }>; reason: z.ZodOptional<z.ZodString>; }, z.core.$strict>>; format: z.ZodLiteral<1>; }, z.core.$strict>;
export function packContentDigest(files: PackFiles, library: string): string;
export const packCopySchema: z.ZodObject<{ format: z.ZodLiteral<2>; pattern: z.ZodString; name: z.ZodString; status: z.ZodEnum<{ deprecated: 'deprecated'; stable: 'stable'; preview: 'preview'; }>; approvalStatus: z.ZodOptional<z.ZodEnum<{ proposed: 'proposed'; approved: 'approved'; deprecated: 'deprecated'; }>>; replacedBy: z.ZodOptional<z.ZodString>; html: z.ZodString; css: z.ZodString; dependencies: z.ZodArray<z.ZodString>; tokens: z.ZodArray<z.ZodString>; themeStylesheet: z.ZodOptional<z.ZodString>; setup: z.ZodOptional<z.ZodString>; contexts: z.ZodOptional<z.ZodObject<{ viewport: z.ZodOptional<z.ZodObject<{ minWidth: z.ZodOptional<z.ZodNumber>; maxWidth: z.ZodOptional<z.ZodNumber>; minHeight: z.ZodOptional<z.ZodNumber>; maxHeight: z.ZodOptional<z.ZodNumber>; }, z.core.$strict>>; themes: z.ZodOptional<z.ZodArray<z.ZodEnum<{ light: 'light'; dark: 'dark'; "high-contrast": 'high-contrast'; }>>>; reason: z.ZodString; }, z.core.$strict>>; revision: z.ZodString; fingerprint: z.ZodString; changeNote: z.ZodOptional<z.ZodString>; origin: z.ZodObject<{ id: z.ZodString; checkpoint: z.ZodOptional<z.ZodString>; }, z.core.$strict>; keep: z.ZodArray<z.ZodObject<{ id: z.ZodString; basis: z.ZodEnum<{ verified: 'verified'; "out-of-context": 'out-of-context'; ungated: 'ungated'; }>; reason: z.ZodOptional<z.ZodString>; }, z.core.$strict>>; }, z.core.$strict>;
export function packDigest(bytes: Uint8Array | string): string;
export const packIdentifier: (kind: keyof typeof PACK_PATTERNS) => z.ZodString;
export function packJsonSchemas(): Record<'component' | 'rules' | 'library' | 'pattern' | 'copy', unknown>;
export const packKeepBasisSchema: z.ZodObject<{ id: z.ZodString; basis: z.ZodEnum<{ verified: 'verified'; "out-of-context": 'out-of-context'; ungated: 'ungated'; }>; reason: z.ZodOptional<z.ZodString>; }, z.core.$strict>;
export const packLibrarySchema: z.ZodObject<{ patterns: z.ZodArray<z.ZodObject<{ pattern: z.ZodString; summary: z.ZodOptional<z.ZodString>; status: z.ZodEnum<{ deprecated: 'deprecated'; stable: 'stable'; preview: 'preview'; }>; approvalStatus: z.ZodOptional<z.ZodEnum<{ proposed: 'proposed'; approved: 'approved'; deprecated: 'deprecated'; }>>; replacedBy: z.ZodOptional<z.ZodString>; scope: z.ZodEnum<{ control: 'control'; composition: 'composition'; }>; facets: z.ZodRecord<z.ZodString, z.ZodArray<z.ZodString>>; digest: z.ZodString; }, z.core.$strict>>; copies: z.ZodArray<z.ZodObject<{ pattern: z.ZodString; name: z.ZodString; status: z.ZodEnum<{ deprecated: 'deprecated'; stable: 'stable'; preview: 'preview'; }>; approvalStatus: z.ZodOptional<z.ZodEnum<{ proposed: 'proposed'; approved: 'approved'; deprecated: 'deprecated'; }>>; replacedBy: z.ZodOptional<z.ZodString>; revision: z.ZodString; fingerprint: z.ZodString; digest: z.ZodString; }, z.core.$strict>>; patternBindings: z.ZodOptional<z.ZodRecord<z.ZodString, z.ZodString>>; library: z.ZodString; title: z.ZodString; package: z.ZodObject<{ name: z.ZodString; version: z.ZodString; }, z.core.$strict>; prefix: z.ZodString; revision: z.ZodOptional<z.ZodString>; digest: z.ZodString; rules: z.ZodString; components: z.ZodArray<z.ZodObject<{ tag: z.ZodString; summary: z.ZodOptional<z.ZodString>; status: z.ZodEnum<{ deprecated: 'deprecated'; stable: 'stable'; preview: 'preview'; }>; digest: z.ZodString; }, z.core.$strict>>; format: z.ZodLiteral<2>; }, z.core.$strict>;
export const packLibraryV1Schema: z.ZodObject<{ library: z.ZodString; title: z.ZodString; package: z.ZodObject<{ name: z.ZodString; version: z.ZodString; }, z.core.$strict>; prefix: z.ZodString; revision: z.ZodOptional<z.ZodString>; digest: z.ZodString; rules: z.ZodString; components: z.ZodArray<z.ZodObject<{ tag: z.ZodString; summary: z.ZodOptional<z.ZodString>; status: z.ZodEnum<{ deprecated: 'deprecated'; stable: 'stable'; preview: 'preview'; }>; digest: z.ZodString; }, z.core.$strict>>; format: z.ZodLiteral<1>; }, z.core.$strict>;
export const packPatternRef: () => z.ZodString;
export const packPatternSchema: z.ZodObject<{ format: z.ZodLiteral<2>; pattern: z.ZodString; summary: z.ZodOptional<z.ZodString>; status: z.ZodEnum<{ deprecated: 'deprecated'; stable: 'stable'; preview: 'preview'; }>; approvalStatus: z.ZodOptional<z.ZodEnum<{ proposed: 'proposed'; approved: 'approved'; deprecated: 'deprecated'; }>>; derivedFrom: z.ZodOptional<z.ZodObject<{ library: z.ZodString; pattern: z.ZodString; version: z.ZodString; revision: z.ZodString; statements: z.ZodRecord<z.ZodString, z.ZodString>; declined: z.ZodOptional<z.ZodRecord<z.ZodString, z.ZodString>>; }, z.core.$strict>>; waivedKeep: z.ZodOptional<z.ZodArray<z.ZodObject<{ id: z.ZodString; reason: z.ZodString; }, z.core.$strict>>>; replacedBy: z.ZodOptional<z.ZodString>; scope: z.ZodEnum<{ control: 'control'; composition: 'composition'; }>; facets: z.ZodRecord<z.ZodString, z.ZodArray<z.ZodString>>; useWhen: z.ZodArray<z.ZodObject<{ id: z.ZodString; text: z.ZodString; approvalStatus: z.ZodOptional<z.ZodEnum<{ proposed: 'proposed'; approved: 'approved'; deprecated: 'deprecated'; }>>; }, z.core.$strict>>; avoidWhen: z.ZodArray<z.ZodObject<{ id: z.ZodString; text: z.ZodString; approvalStatus: z.ZodOptional<z.ZodEnum<{ proposed: 'proposed'; approved: 'approved'; deprecated: 'deprecated'; }>>; }, z.core.$strict>>; keep: z.ZodArray<z.ZodObject<{ id: z.ZodString; text: z.ZodString; gate: z.ZodOptional<z.ZodString>; approvalStatus: z.ZodOptional<z.ZodEnum<{ proposed: 'proposed'; approved: 'approved'; deprecated: 'deprecated'; }>>; }, z.core.$strict>>; customize: z.ZodArray<z.ZodObject<{ id: z.ZodString; text: z.ZodString; approvalStatus: z.ZodOptional<z.ZodEnum<{ proposed: 'proposed'; approved: 'approved'; deprecated: 'deprecated'; }>>; }, z.core.$strict>>; setups: z.ZodRecord<z.ZodString, z.ZodObject<{ text: z.ZodString; targets: z.ZodRecord<z.ZodString, z.ZodObject<{ role: z.ZodUnion<readonly [z.ZodString, z.ZodArray<z.ZodString>]>; name: z.ZodOptional<z.ZodString>; nameStartsWith: z.ZodOptional<z.ZodString>; nameContains: z.ZodOptional<z.ZodString>; }, z.core.$strict>>; }, z.core.$strict>>; gates: z.ZodRecord<z.ZodString, z.ZodObject<{ setup: z.ZodString; context: z.ZodOptional<z.ZodObject<{ viewport: z.ZodOptional<z.ZodObject<{ width: z.ZodNumber; height: z.ZodNumber; }, z.core.$strict>>; container: z.ZodOptional<z.ZodObject<{ width: z.ZodNumber; height: z.ZodOptional<z.ZodNumber>; }, z.core.$strict>>; theme: z.ZodOptional<z.ZodEnum<{ light: 'light'; dark: 'dark'; "high-contrast": 'high-contrast'; }>>; locale: z.ZodOptional<z.ZodString>; reducedMotion: z.ZodOptional<z.ZodEnum<{ "no-preference": 'no-preference'; reduce: 'reduce'; }>>; motion: z.ZodOptional<z.ZodEnum<{ natural: 'natural'; settled: 'settled'; }>>; }, z.core.$strict>>; scenario: z.ZodArray<z.ZodUnion<readonly [z.ZodObject<{ id: z.ZodString; action: z.ZodUnion<readonly [z.ZodObject<{ click: z.ZodString; }, z.core.$strict>, z.ZodObject<{ focus: z.ZodString; }, z.core.$strict>, z.ZodObject<{ hover: z.ZodString; }, z.core.$strict>, z.ZodObject<{ fill: z.ZodString; value: z.ZodString; }, z.core.$strict>, z.ZodObject<{ press: z.ZodString; target: z.ZodOptional<z.ZodString>; }, z.core.$strict>]>; }, z.core.$strict>, z.ZodObject<{ id: z.ZodString; expect: z.ZodUnion<readonly [z.ZodObject<{ event: z.ZodEnum<{ change: 'change'; input: 'input'; submit: 'submit'; reset: 'reset'; }>; target: z.ZodOptional<z.ZodString>; since: z.ZodString; timeoutMs: z.ZodOptional<z.ZodNumber>; absent: z.ZodOptional<z.ZodBoolean>; }, z.core.$strict>, z.ZodObject<{ target: z.ZodString; form: z.ZodObject<{ name: z.ZodString; value: z.ZodNullable<z.ZodString>; }, z.core.$strict>; timeoutMs: z.ZodOptional<z.ZodNumber>; }, z.core.$strict>, z.ZodObject<{ target: z.ZodString; validity: z.ZodObject<{ valid: z.ZodBoolean; }, z.core.$strict>; timeoutMs: z.ZodOptional<z.ZodNumber>; }, z.core.$strict>, z.ZodObject<{ target: z.ZodString; a11y: z.ZodObject<{ role: z.ZodOptional<z.ZodUnion<readonly [z.ZodString, z.ZodArray<z.ZodString>]>>; name: z.ZodOptional<z.ZodString>; nameNonEmpty: z.ZodOptional<z.ZodBoolean>; nameContains: z.ZodOptional<z.ZodString>; expanded: z.ZodOptional<z.ZodBoolean>; selected: z.ZodOptional<z.ZodBoolean>; checked: z.ZodOptional<z.ZodUnion<readonly [z.ZodBoolean, z.ZodLiteral<'mixed'>]>>; pressed: z.ZodOptional<z.ZodUnion<readonly [z.ZodBoolean, z.ZodLiteral<'mixed'>]>>; disabled: z.ZodOptional<z.ZodBoolean>; invalid: z.ZodOptional<z.ZodUnion<readonly [z.ZodBoolean, z.ZodLiteral<'grammar'>, z.ZodLiteral<'spelling'>]>>; readonly: z.ZodOptional<z.ZodBoolean>; required: z.ZodOptional<z.ZodBoolean>; level: z.ZodOptional<z.ZodNumber>; }, z.core.$strict>; timeoutMs: z.ZodOptional<z.ZodNumber>; }, z.core.$strict>, z.ZodObject<{ target: z.ZodString; focus: z.ZodBoolean; timeoutMs: z.ZodOptional<z.ZodNumber>; }, z.core.$strict>, z.ZodObject<{ target: z.ZodString; layout: z.ZodObject<{ minHeight: z.ZodOptional<z.ZodNumber>; minWidth: z.ZodOptional<z.ZodNumber>; noOverflow: z.ZodOptional<z.ZodBoolean>; noOuterMargin: z.ZodOptional<z.ZodBoolean>; }, z.core.$strict>; timeoutMs: z.ZodOptional<z.ZodNumber>; }, z.core.$strict>]>; }, z.core.$strict>]>>; }, z.core.$strict>>; implementations: z.ZodArray<z.ZodDiscriminatedUnion<[z.ZodObject<{ kind: z.ZodLiteral<'component'>; tag: z.ZodString; linkage: z.ZodLiteral<'instance'>; }, z.core.$strict>, z.ZodObject<{ kind: z.ZodLiteral<'copy'>; name: z.ZodString; linkage: z.ZodLiteral<'copy'>; }, z.core.$strict>], 'kind'>>; }, z.core.$strict>;
export const packRulesSchema: z.ZodObject<{ library: z.ZodString; rules: z.ZodArray<z.ZodObject<{ id: z.ZodString; text: z.ZodString; appliesTo: z.ZodObject<{ tags: z.ZodOptional<z.ZodArray<z.ZodString>>; attributes: z.ZodOptional<z.ZodArray<z.ZodString>>; }, z.core.$strict>; basis: z.ZodEnum<{ verified: 'verified'; authored: 'authored'; }>; }, z.core.$strict>>; format: z.ZodLiteral<2>; }, z.core.$strict>;
export const packRulesV1Schema: z.ZodObject<{ library: z.ZodString; rules: z.ZodArray<z.ZodObject<{ id: z.ZodString; text: z.ZodString; appliesTo: z.ZodObject<{ tags: z.ZodOptional<z.ZodArray<z.ZodString>>; attributes: z.ZodOptional<z.ZodArray<z.ZodString>>; }, z.core.$strict>; basis: z.ZodEnum<{ verified: 'verified'; authored: 'authored'; }>; }, z.core.$strict>>; format: z.ZodLiteral<1>; }, z.core.$strict>;
export const packText: (max: number, lines?: 'single' | 'multi', min?: number) => z.ZodString;
export function readPackFiles(root: string): Promise<Map<string, Uint8Array>>;
```

## `./pack/*.schema.json`

File: `./schema/pack/*.schema.json`

## `./pattern.schema.json`

File: `./schema/pattern.schema.json`

## `./preview`

```ts
export function setCustomElementsManifest(manifest: unknown): void;
```

## `./schema`

```ts
export const BRIEF_DEFAULT_BYTES: 28000;
export const a11yRequestSchema: z.ZodObject<{ id: z.ZodOptional<z.ZodString>; filter: z.ZodOptional<z.ZodObject<{ ids: z.ZodOptional<z.ZodArray<z.ZodString>>; file: z.ZodOptional<z.ZodString>; tags: z.ZodOptional<z.ZodArray<z.ZodString>>; match: z.ZodOptional<z.ZodString>; kind: z.ZodOptional<z.ZodArray<z.ZodEnum<{ story: 'story'; gate: 'gate'; native: 'native'; }>>>; pattern: z.ZodOptional<z.ZodString>; }, z.core.$strict>>; set: z.ZodOptional<z.ZodString>; checkpoint: z.ZodOptional<z.ZodString>; context: z.ZodOptional<z.ZodObject<{ viewport: z.ZodOptional<z.ZodObject<{ width: z.ZodNumber; height: z.ZodNumber; }, z.core.$strict>>; container: z.ZodOptional<z.ZodOptional<z.ZodObject<{ width: z.ZodNumber; height: z.ZodOptional<z.ZodNumber>; }, z.core.$strict>>>; theme: z.ZodOptional<z.ZodEnum<{ light: 'light'; dark: 'dark'; "high-contrast": 'high-contrast'; }>>; pointer: z.ZodOptional<z.ZodOptional<z.ZodEnum<{ coarse: 'coarse'; fine: 'fine'; }>>>; reducedMotion: z.ZodOptional<z.ZodEnum<{ "no-preference": 'no-preference'; reduce: 'reduce'; }>>; motion: z.ZodOptional<z.ZodEnum<{ natural: 'natural'; settled: 'settled'; }>>; themeMedia: z.ZodOptional<z.ZodOptional<z.ZodLiteral<'browser-default'>>>; locale: z.ZodOptional<z.ZodString>; }, z.core.$strict>>; timeoutMs: z.ZodOptional<z.ZodNumber>; workers: z.ZodOptional<z.ZodNumber>; }, z.core.$strict>;
export const a11yRunSchema: z.ZodObject<{ reports: z.ZodArray<z.ZodObject<{ id: z.ZodString; checkpoint: z.ZodString; job: z.ZodOptional<z.ZodObject<{ name: z.ZodString; step: z.ZodNumber; description: z.ZodOptional<z.ZodString>; }, z.core.$strict>>; failures: z.ZodArray<z.ZodObject<{ category: z.ZodEnum<{ render: 'render'; play: 'play'; }>; message: z.ZodString; }, z.core.$strict>>; status: z.ZodEnum<{ passed: 'passed'; warning: 'warning'; failed: 'failed'; "not-run": 'not-run'; }>; policy: z.ZodEnum<{ error: 'error'; todo: 'todo'; off: 'off'; disabled: 'disabled'; manual: 'manual'; }>; reason: z.ZodOptional<z.ZodString>; violations: z.ZodArray<z.ZodObject<{ id: z.ZodString; impact: z.ZodNullable<z.ZodString>; help: z.ZodString; targets: z.ZodArray<z.ZodString>; details: z.ZodArray<z.ZodString>; }, z.core.$strict>>; incomplete: z.ZodNumber; incompleteChecks: z.ZodArray<z.ZodObject<{ id: z.ZodString; impact: z.ZodNullable<z.ZodString>; help: z.ZodString; targets: z.ZodArray<z.ZodString>; details: z.ZodArray<z.ZodString>; }, z.core.$strict>>; exceptions: z.ZodArray<z.ZodObject<{ rule: z.ZodString; target: z.ZodString; reason: z.ZodString; matched: z.ZodArray<z.ZodString>; }, z.core.$strict>>; engine: z.ZodOptional<z.ZodString>; }, z.core.$strict>>; counts: z.ZodObject<{ total: z.ZodNumber; passed: z.ZodNumber; warning: z.ZodNumber; failed: z.ZodNumber; notRun: z.ZodNumber; }, z.core.$strict>; workers: z.ZodNumber; elapsedMs: z.ZodNumber; }, z.core.$strict>;
export const approvalStatusSchema: z.ZodEnum<{ proposed: 'proposed'; approved: 'approved'; deprecated: 'deprecated'; }>;
export const baselineRequestSchema: z.ZodObject<{ notes: z.ZodOptional<z.ZodArray<z.ZodString>>; id: z.ZodOptional<z.ZodString>; filter: z.ZodOptional<z.ZodObject<{ ids: z.ZodOptional<z.ZodArray<z.ZodString>>; file: z.ZodOptional<z.ZodString>; tags: z.ZodOptional<z.ZodArray<z.ZodString>>; match: z.ZodOptional<z.ZodString>; kind: z.ZodOptional<z.ZodArray<z.ZodEnum<{ story: 'story'; gate: 'gate'; native: 'native'; }>>>; pattern: z.ZodOptional<z.ZodString>; }, z.core.$strict>>; runs: z.ZodOptional<z.ZodNumber>; checkpoint: z.ZodOptional<z.ZodString>; context: z.ZodOptional<z.ZodObject<{ viewport: z.ZodOptional<z.ZodObject<{ width: z.ZodNumber; height: z.ZodNumber; }, z.core.$strict>>; container: z.ZodOptional<z.ZodOptional<z.ZodObject<{ width: z.ZodNumber; height: z.ZodOptional<z.ZodNumber>; }, z.core.$strict>>>; theme: z.ZodOptional<z.ZodEnum<{ light: 'light'; dark: 'dark'; "high-contrast": 'high-contrast'; }>>; pointer: z.ZodOptional<z.ZodOptional<z.ZodEnum<{ coarse: 'coarse'; fine: 'fine'; }>>>; reducedMotion: z.ZodOptional<z.ZodEnum<{ "no-preference": 'no-preference'; reduce: 'reduce'; }>>; motion: z.ZodOptional<z.ZodEnum<{ natural: 'natural'; settled: 'settled'; }>>; themeMedia: z.ZodOptional<z.ZodOptional<z.ZodLiteral<'browser-default'>>>; locale: z.ZodOptional<z.ZodString>; }, z.core.$strict>>; timeoutMs: z.ZodOptional<z.ZodNumber>; }, z.core.$strict>;
export const briefComponentSchema: z.ZodObject<{ library: z.ZodOptional<z.ZodString>; import: z.ZodOptional<z.ZodString>; status: z.ZodOptional<z.ZodEnum<{ deprecated: 'deprecated'; preview: 'preview'; }>>; replacedBy: z.ZodOptional<z.ZodString>; summary: z.ZodOptional<z.ZodString>; formAssociated: z.ZodOptional<z.ZodString>; attributes: z.ZodOptional<z.ZodArray<z.ZodString>>; slots: z.ZodOptional<z.ZodArray<z.ZodString>>; events: z.ZodOptional<z.ZodArray<z.ZodString>>; commands: z.ZodOptional<z.ZodArray<z.ZodString>>; cssProperties: z.ZodOptional<z.ZodArray<z.ZodString>>; role: z.ZodOptional<z.ZodArray<z.ZodString>>; usage: z.ZodOptional<z.ZodArray<z.ZodString>>; a11y: z.ZodOptional<z.ZodArray<z.ZodString>>; example: z.ZodOptional<z.ZodString>; examples: z.ZodOptional<z.ZodArray<z.ZodString>>; themes: z.ZodOptional<z.ZodArray<z.ZodString>>; patterns: z.ZodOptional<z.ZodArray<z.ZodString>>; detail: z.ZodOptional<z.ZodString>; missing: z.ZodOptional<z.ZodArray<z.ZodString>>; }, z.core.$strict>;
export const briefRequestSchema: z.ZodObject<{ tags: z.ZodOptional<z.ZodArray<z.ZodString>>; file: z.ZodOptional<z.ZodString>; packs: z.ZodOptional<z.ZodArray<z.ZodString>>; detail: z.ZodOptional<z.ZodEnum<{ brief: 'brief'; full: 'full'; }>>; excludeRules: z.ZodOptional<z.ZodArray<z.ZodString>>; maxBytes: z.ZodOptional<z.ZodNumber>; }, z.core.$strict>;
export const briefResultSchema: z.ZodObject<{ about: z.ZodString; libraries: z.ZodArray<z.ZodObject<{ library: z.ZodString; title: z.ZodOptional<z.ZodString>; package: z.ZodOptional<z.ZodString>; version: z.ZodOptional<z.ZodString>; pack: z.ZodString; }, z.core.$strict>>; components: z.ZodOptional<z.ZodRecord<z.ZodString, z.ZodObject<{ library: z.ZodOptional<z.ZodString>; import: z.ZodOptional<z.ZodString>; status: z.ZodOptional<z.ZodEnum<{ deprecated: 'deprecated'; preview: 'preview'; }>>; replacedBy: z.ZodOptional<z.ZodString>; summary: z.ZodOptional<z.ZodString>; formAssociated: z.ZodOptional<z.ZodString>; attributes: z.ZodOptional<z.ZodArray<z.ZodString>>; slots: z.ZodOptional<z.ZodArray<z.ZodString>>; events: z.ZodOptional<z.ZodArray<z.ZodString>>; commands: z.ZodOptional<z.ZodArray<z.ZodString>>; cssProperties: z.ZodOptional<z.ZodArray<z.ZodString>>; role: z.ZodOptional<z.ZodArray<z.ZodString>>; usage: z.ZodOptional<z.ZodArray<z.ZodString>>; a11y: z.ZodOptional<z.ZodArray<z.ZodString>>; example: z.ZodOptional<z.ZodString>; examples: z.ZodOptional<z.ZodArray<z.ZodString>>; themes: z.ZodOptional<z.ZodArray<z.ZodString>>; patterns: z.ZodOptional<z.ZodArray<z.ZodString>>; detail: z.ZodOptional<z.ZodString>; missing: z.ZodOptional<z.ZodArray<z.ZodString>>; }, z.core.$strict>>>; rules: z.ZodOptional<z.ZodArray<z.ZodObject<{ id: z.ZodString; text: z.ZodString; for: z.ZodOptional<z.ZodArray<z.ZodString>>; }, z.core.$strict>>>; catalog: z.ZodOptional<z.ZodArray<z.ZodString>>; unknown: z.ZodArray<z.ZodObject<{ name: z.ZodString; ambiguous: z.ZodOptional<z.ZodLiteral<true>>; nearest: z.ZodArray<z.ZodString>; }, z.core.$strict>>; omitted: z.ZodArray<z.ZodObject<{ what: z.ZodString; get: z.ZodString; tags: z.ZodOptional<z.ZodArray<z.ZodString>>; }, z.core.$strict>>; problems: z.ZodArray<z.ZodObject<{ pack: z.ZodString; code: z.ZodString; message: z.ZodString; }, z.core.$strict>>; }, z.core.$strict>;
export const buildOutputSchema: z.ZodObject<{ directory: z.ZodString; shellBytes: z.ZodNumber; budget: z.ZodNumber; files: z.ZodArray<z.ZodString>; }, z.core.$strict>;
export const captureFilterSchema: z.ZodObject<{ ids: z.ZodOptional<z.ZodArray<z.ZodString>>; file: z.ZodOptional<z.ZodString>; tags: z.ZodOptional<z.ZodArray<z.ZodString>>; match: z.ZodOptional<z.ZodString>; kind: z.ZodOptional<z.ZodArray<z.ZodEnum<{ component: 'component'; story: 'story'; job: 'job'; gate: 'gate'; }>>>; }, z.core.$strict>;
export const captureRefSchema: z.ZodObject<{ set: z.ZodString; id: z.ZodString; }, z.core.$strict>;
export const captureRequestSchema: z.ZodObject<{ id: z.ZodString; checkpoint: z.ZodOptional<z.ZodString>; set: z.ZodOptional<z.ZodString>; context: z.ZodOptional<z.ZodObject<{ viewport: z.ZodOptional<z.ZodObject<{ width: z.ZodNumber; height: z.ZodNumber; }, z.core.$strict>>; container: z.ZodOptional<z.ZodOptional<z.ZodObject<{ width: z.ZodNumber; height: z.ZodOptional<z.ZodNumber>; }, z.core.$strict>>>; theme: z.ZodOptional<z.ZodEnum<{ light: 'light'; dark: 'dark'; "high-contrast": 'high-contrast'; }>>; pointer: z.ZodOptional<z.ZodOptional<z.ZodEnum<{ coarse: 'coarse'; fine: 'fine'; }>>>; reducedMotion: z.ZodOptional<z.ZodEnum<{ "no-preference": 'no-preference'; reduce: 'reduce'; }>>; motion: z.ZodOptional<z.ZodEnum<{ natural: 'natural'; settled: 'settled'; }>>; themeMedia: z.ZodOptional<z.ZodOptional<z.ZodLiteral<'browser-default'>>>; locale: z.ZodOptional<z.ZodString>; }, z.core.$strict>>; screenshot: z.ZodOptional<z.ZodString>; timeoutMs: z.ZodOptional<z.ZodNumber>; }, z.core.$strict>;
export const captureSetRequestSchema: z.ZodObject<{ ids: z.ZodOptional<z.ZodArray<z.ZodString>>; filter: z.ZodOptional<z.ZodObject<{ ids: z.ZodOptional<z.ZodArray<z.ZodString>>; file: z.ZodOptional<z.ZodString>; tags: z.ZodOptional<z.ZodArray<z.ZodString>>; match: z.ZodOptional<z.ZodString>; kind: z.ZodOptional<z.ZodArray<z.ZodEnum<{ component: 'component'; story: 'story'; job: 'job'; gate: 'gate'; }>>>; }, z.core.$strict>>; context: z.ZodOptional<z.ZodObject<{ viewport: z.ZodOptional<z.ZodObject<{ width: z.ZodNumber; height: z.ZodNumber; }, z.core.$strict>>; container: z.ZodOptional<z.ZodOptional<z.ZodObject<{ width: z.ZodNumber; height: z.ZodOptional<z.ZodNumber>; }, z.core.$strict>>>; theme: z.ZodOptional<z.ZodEnum<{ light: 'light'; dark: 'dark'; "high-contrast": 'high-contrast'; }>>; pointer: z.ZodOptional<z.ZodOptional<z.ZodEnum<{ coarse: 'coarse'; fine: 'fine'; }>>>; reducedMotion: z.ZodOptional<z.ZodEnum<{ "no-preference": 'no-preference'; reduce: 'reduce'; }>>; motion: z.ZodOptional<z.ZodEnum<{ natural: 'natural'; settled: 'settled'; }>>; themeMedia: z.ZodOptional<z.ZodOptional<z.ZodLiteral<'browser-default'>>>; locale: z.ZodOptional<z.ZodString>; }, z.core.$strict>>; checkpoint: z.ZodOptional<z.ZodString>; label: z.ZodOptional<z.ZodString>; axe: z.ZodOptional<z.ZodBoolean>; timeoutMs: z.ZodOptional<z.ZodNumber>; workers: z.ZodOptional<z.ZodNumber>; }, z.core.$strict>;
export const captureSetRunSchema: z.ZodObject<{ set: z.ZodString; label: z.ZodNullable<z.ZodString>; revision: z.ZodNullable<z.ZodString>; dirty: z.ZodNullable<z.ZodBoolean>; counts: z.ZodObject<{ captured: z.ZodNumber; unavailable: z.ZodNumber; axe: z.ZodObject<{ passed: z.ZodNumber; failed: z.ZodNumber; incomplete: z.ZodNumber; }, z.core.$strict>; }, z.core.$strict>; unavailable: z.ZodArray<z.ZodObject<{ id: z.ZodString; reason: z.ZodString; }, z.core.$strict>>; skipped: z.ZodObject<{ jobs: z.ZodNumber; gates: z.ZodNumber; next: z.ZodOptional<z.ZodLiteral<'specimen-job-run'>>; gatesNext: z.ZodOptional<z.ZodLiteral<'specimen-run'>>; reason: z.ZodOptional<z.ZodString>; }, z.core.$strict>; }, z.core.$strict>;
export const cardEffectSchema: z.ZodObject<{ gatesBefore: z.ZodObject<{ passed: z.ZodNumber; failed: z.ZodNumber; }, z.core.$strict>; gatesAfter: z.ZodObject<{ passed: z.ZodNumber; failed: z.ZodNumber; }, z.core.$strict>; checksSummary: z.ZodOptional<z.ZodString>; regression: z.ZodBoolean; }, z.core.$strict>;
export const cardOwnerSchema: z.ZodEnum<{ default: 'default'; company: 'company'; product: 'product'; }>;
export const cardPatternActionSchema: z.ZodUnion<readonly [z.ZodObject<{ kind: z.ZodLiteral<'fork'>; library: z.ZodString; pattern: z.ZodString; patternPath: z.ZodString; source: z.ZodOptional<z.ZodString>; bind: z.ZodOptional<z.ZodBoolean>; configPath: z.ZodOptional<z.ZodString>; }, z.core.$strict>, z.ZodObject<{ kind: z.ZodLiteral<'merge'>; library: z.ZodString; pattern: z.ZodString; patternPath: z.ZodString; upstreamLibrary: z.ZodString; upstreamPattern: z.ZodString; upstreamVersion: z.ZodString; upstreamDigests: z.ZodRecord<z.ZodString, z.ZodString>; upstreamPath: z.ZodString; localDigest: z.ZodOptional<z.ZodString>; configPath: z.ZodOptional<z.ZodString>; stagedPattern: z.ZodRecord<z.ZodString, z.ZodUnknown>; }, z.core.$strict>]>;
export const cardRiskSchema: z.ZodObject<{ affects: z.ZodArray<z.ZodString>; undoable: z.ZodBoolean; }, z.core.$strict>;
export const cardScopeSchema: z.ZodEnum<{ release: 'release'; guidance: 'guidance'; interface: 'interface'; }>;
export const cardSeveritySchema: z.ZodEnum<{ blocker: 'blocker'; major: 'major'; minor: 'minor'; }>;
export const cardStatusSchema: z.ZodEnum<{ approved: 'approved'; open: 'open'; provisional: 'provisional'; "changes-requested": 'changes-requested'; rejected: 'rejected'; deferred: 'deferred'; withdrawn: 'withdrawn'; }>;
export const cardTriggerSchema: z.ZodEnum<{ "split-3-to-2": 'split-3-to-2'; "conflicts-recorded-decision": 'conflicts-recorded-decision'; "no-precedent": 'no-precedent'; "guidance-change": 'guidance-change'; "irreversible-or-default": 'irreversible-or-default'; "pre-ship-release": 'pre-ship-release'; "keep-waiver": 'keep-waiver'; }>;
export const cardUnmeasuredEntrySchema: z.ZodObject<{ area: z.ZodString; reason: z.ZodString; addToMeasure: z.ZodString; }, z.core.$strict>;
export const cardVisualSchema: z.ZodObject<{ kind: z.ZodEnum<{ captures: 'captures'; transcript: 'transcript'; diff: 'diff'; }>; before: z.ZodOptional<z.ZodString>; after: z.ZodOptional<z.ZodString>; context: z.ZodOptional<z.ZodObject<{ state: z.ZodOptional<z.ZodString>; viewport: z.ZodOptional<z.ZodString>; theme: z.ZodOptional<z.ZodString>; modality: z.ZodOptional<z.ZodEnum<{ pointer: 'pointer'; keyboard: 'keyboard'; "screen-reader": 'screen-reader'; "low-vision": 'low-vision'; }>>; }, z.core.$strict>>; summary: z.ZodString; }, z.core.$strict>;
export const cardWhySchema: z.ZodObject<{ findings: z.ZodArray<z.ZodObject<{ summary: z.ZodString; evidence: z.ZodEnum<{ observed: 'observed'; hypothesis: 'hypothesis'; }>; }, z.core.$strict>>; evidenceForBothSides: z.ZodOptional<z.ZodObject<{ for: z.ZodArray<z.ZodString>; against: z.ZodArray<z.ZodString>; }, z.core.$strict>>; reviewerCount: z.ZodNumber; split: z.ZodString; trigger: z.ZodEnum<{ "split-3-to-2": 'split-3-to-2'; "conflicts-recorded-decision": 'conflicts-recorded-decision'; "no-precedent": 'no-precedent'; "guidance-change": 'guidance-change'; "irreversible-or-default": 'irreversible-or-default'; "pre-ship-release": 'pre-ship-release'; "keep-waiver": 'keep-waiver'; }>; }, z.core.$strict>;
export const checkpointsRequestSchema: z.ZodObject<{ id: z.ZodString; checkpoints: z.ZodOptional<z.ZodArray<z.ZodString>>; context: z.ZodOptional<z.ZodObject<{ viewport: z.ZodOptional<z.ZodObject<{ width: z.ZodNumber; height: z.ZodNumber; }, z.core.$strict>>; container: z.ZodOptional<z.ZodOptional<z.ZodObject<{ width: z.ZodNumber; height: z.ZodOptional<z.ZodNumber>; }, z.core.$strict>>>; theme: z.ZodOptional<z.ZodEnum<{ light: 'light'; dark: 'dark'; "high-contrast": 'high-contrast'; }>>; pointer: z.ZodOptional<z.ZodOptional<z.ZodEnum<{ coarse: 'coarse'; fine: 'fine'; }>>>; reducedMotion: z.ZodOptional<z.ZodEnum<{ "no-preference": 'no-preference'; reduce: 'reduce'; }>>; motion: z.ZodOptional<z.ZodEnum<{ natural: 'natural'; settled: 'settled'; }>>; themeMedia: z.ZodOptional<z.ZodOptional<z.ZodLiteral<'browser-default'>>>; locale: z.ZodOptional<z.ZodString>; }, z.core.$strict>>; label: z.ZodOptional<z.ZodString>; axe: z.ZodOptional<z.ZodBoolean>; timeoutMs: z.ZodOptional<z.ZodNumber>; pin: z.ZodOptional<z.ZodObject<{ clock: z.ZodOptional<z.ZodString>; }, z.core.$strict>>; }, z.core.$strict>;
export const checkpointsRunSchema: z.ZodObject<{ set: z.ZodString; label: z.ZodNullable<z.ZodString>; id: z.ZodString; revision: z.ZodNullable<z.ZodString>; dirty: z.ZodNullable<z.ZodBoolean>; pinned: z.ZodObject<{ clock: z.ZodString; random: z.ZodLiteral<'seeded'>; }, z.core.$strict>; captures: z.ZodArray<z.ZodObject<{ key: z.ZodString; name: z.ZodString; step: z.ZodNumber; status: z.ZodEnum<{ captured: 'captured'; unchanged: 'unchanged'; "not-taken": 'not-taken'; }>; screenshot: z.ZodNullable<z.ZodString>; reason: z.ZodOptional<z.ZodString>; }, z.core.$strict>>; counts: z.ZodObject<{ captured: z.ZodNumber; unavailable: z.ZodNumber; axe: z.ZodObject<{ passed: z.ZodNumber; failed: z.ZodNumber; incomplete: z.ZodNumber; }, z.core.$strict>; }, z.core.$strict>; }, z.core.$strict>;
export const compareRequestSchema: z.ZodObject<{ ids: z.ZodArray<z.ZodString>; context: z.ZodOptional<z.ZodObject<{ viewport: z.ZodOptional<z.ZodObject<{ width: z.ZodNumber; height: z.ZodNumber; }, z.core.$strict>>; container: z.ZodOptional<z.ZodOptional<z.ZodObject<{ width: z.ZodNumber; height: z.ZodOptional<z.ZodNumber>; }, z.core.$strict>>>; theme: z.ZodOptional<z.ZodEnum<{ light: 'light'; dark: 'dark'; "high-contrast": 'high-contrast'; }>>; pointer: z.ZodOptional<z.ZodOptional<z.ZodEnum<{ coarse: 'coarse'; fine: 'fine'; }>>>; reducedMotion: z.ZodOptional<z.ZodEnum<{ "no-preference": 'no-preference'; reduce: 'reduce'; }>>; motion: z.ZodOptional<z.ZodEnum<{ natural: 'natural'; settled: 'settled'; }>>; themeMedia: z.ZodOptional<z.ZodOptional<z.ZodLiteral<'browser-default'>>>; locale: z.ZodOptional<z.ZodString>; }, z.core.$strict>>; checkpoint: z.ZodOptional<z.ZodString>; timeoutMs: z.ZodOptional<z.ZodNumber>; workers: z.ZodOptional<z.ZodNumber>; }, z.core.$strict>;
export const compareRunSchema: z.ZodObject<{ set: z.ZodString; context: z.ZodObject<{ viewport: z.ZodObject<{ width: z.ZodNumber; height: z.ZodNumber; }, z.core.$strict>; container: z.ZodOptional<z.ZodObject<{ width: z.ZodNumber; height: z.ZodOptional<z.ZodNumber>; }, z.core.$strict>>; theme: z.ZodEnum<{ light: 'light'; dark: 'dark'; "high-contrast": 'high-contrast'; }>; pointer: z.ZodOptional<z.ZodEnum<{ coarse: 'coarse'; fine: 'fine'; }>>; reducedMotion: z.ZodEnum<{ "no-preference": 'no-preference'; reduce: 'reduce'; }>; motion: z.ZodEnum<{ natural: 'natural'; settled: 'settled'; }>; themeMedia: z.ZodOptional<z.ZodLiteral<'browser-default'>>; locale: z.ZodString; }, z.core.$strict>; checkpoint: z.ZodString; captures: z.ZodArray<z.ZodObject<{ id: z.ZodString; status: z.ZodEnum<{ captured: 'captured'; unavailable: 'unavailable'; }>; axe: z.ZodEnum<{ passed: 'passed'; warning: 'warning'; failed: 'failed'; "not-run": 'not-run'; }>; violations: z.ZodArray<z.ZodString>; screenshot: z.ZodNullable<z.ZodString>; reason: z.ZodOptional<z.ZodString>; }, z.core.$strict>>; differences: z.ZodArray<z.ZodObject<{ id: z.ZodString; against: z.ZodString; status: z.ZodEnum<{ changed: 'changed'; "no-change-observed": 'no-change-observed'; "insufficient-evidence": 'insufficient-evidence'; }>; channels: z.ZodArray<z.ZodEnum<{ dom: 'dom'; a11y: 'a11y'; layout: 'layout'; styles: 'styles'; state: 'state'; events: 'events'; }>>; }, z.core.$strict>>; page: z.ZodString; }, z.core.$strict>;
export const componentSchemaSchema: z.ZodObject<{ tag: z.ZodString; sources: z.ZodArray<z.ZodString>; module: z.ZodOptional<z.ZodString>; properties: z.ZodArray<z.ZodObject<{ name: z.ZodString; type: z.ZodOptional<z.ZodString>; attribute: z.ZodOptional<z.ZodString>; values: z.ZodOptional<z.ZodArray<z.ZodUnion<readonly [z.ZodString, z.ZodNumber, z.ZodBoolean, z.ZodNull]>>>; default: z.ZodOptional<z.ZodString>; description: z.ZodOptional<z.ZodString>; }, z.core.$strict>>; attributes: z.ZodArray<z.ZodObject<{ name: z.ZodString; type: z.ZodOptional<z.ZodString>; attribute: z.ZodOptional<z.ZodString>; values: z.ZodOptional<z.ZodArray<z.ZodUnion<readonly [z.ZodString, z.ZodNumber, z.ZodBoolean, z.ZodNull]>>>; default: z.ZodOptional<z.ZodString>; description: z.ZodOptional<z.ZodString>; }, z.core.$strict>>; slots: z.ZodArray<z.ZodObject<{ name: z.ZodString; description: z.ZodOptional<z.ZodString>; }, z.core.$strict>>; events: z.ZodArray<z.ZodObject<{ name: z.ZodString; type: z.ZodOptional<z.ZodString>; description: z.ZodOptional<z.ZodString>; }, z.core.$strict>>; cssProperties: z.ZodArray<z.ZodObject<{ name: z.ZodString; default: z.ZodOptional<z.ZodString>; description: z.ZodOptional<z.ZodString>; }, z.core.$strict>>; commands: z.ZodArray<z.ZodObject<{ id: z.ZodString; label: z.ZodOptional<z.ZodString>; description: z.ZodOptional<z.ZodString>; }, z.core.$strict>>; unknown: z.ZodArray<z.ZodString>; }, z.core.$strict>;
export const contextSchema: z.ZodObject<{ viewport: z.ZodObject<{ width: z.ZodNumber; height: z.ZodNumber; }, z.core.$strict>; container: z.ZodOptional<z.ZodObject<{ width: z.ZodNumber; height: z.ZodOptional<z.ZodNumber>; }, z.core.$strict>>; theme: z.ZodEnum<{ light: 'light'; dark: 'dark'; "high-contrast": 'high-contrast'; }>; pointer: z.ZodOptional<z.ZodEnum<{ coarse: 'coarse'; fine: 'fine'; }>>; reducedMotion: z.ZodEnum<{ "no-preference": 'no-preference'; reduce: 'reduce'; }>; motion: z.ZodEnum<{ natural: 'natural'; settled: 'settled'; }>; themeMedia: z.ZodOptional<z.ZodLiteral<'browser-default'>>; locale: z.ZodString; }, z.core.$strict>;
export const contractRequestSchema: z.ZodObject<{ component: z.ZodOptional<z.ZodString>; filter: z.ZodOptional<z.ZodObject<{ ids: z.ZodOptional<z.ZodArray<z.ZodString>>; file: z.ZodOptional<z.ZodString>; tags: z.ZodOptional<z.ZodArray<z.ZodString>>; match: z.ZodOptional<z.ZodString>; kind: z.ZodOptional<z.ZodArray<z.ZodEnum<{ story: 'story'; gate: 'gate'; native: 'native'; }>>>; pattern: z.ZodOptional<z.ZodString>; }, z.core.$strict>>; timeoutMs: z.ZodOptional<z.ZodNumber>; workers: z.ZodOptional<z.ZodNumber>; keepPackPass: z.ZodOptional<z.ZodBoolean>; }, z.core.$strict>;
export const contractRunSchema: z.ZodObject<{ rules: z.ZodArray<z.ZodString>; valid: z.ZodBoolean; findings: z.ZodArray<z.ZodObject<{ code: z.ZodString; severity: z.ZodEnum<{ warning: 'warning'; error: 'error'; }>; message: z.ZodString; suggestion: z.ZodString; component: z.ZodOptional<z.ZodString>; file: z.ZodOptional<z.ZodString>; attribute: z.ZodOptional<z.ZodString>; property: z.ZodOptional<z.ZodString>; story: z.ZodOptional<z.ZodString>; }, z.core.$strict>>; counts: z.ZodObject<{ errors: z.ZodNumber; warnings: z.ZodNumber; }, z.core.$strict>; stats: z.ZodObject<{ components: z.ZodNumber; storyFiles: z.ZodNumber; scoped: z.ZodBoolean; }, z.core.$strict>; cases: z.ZodObject<{ total: z.ZodNumber; passed: z.ZodNumber; failed: z.ZodArray<z.ZodObject<{ id: z.ZodString; message: z.ZodString; }, z.core.$strict>>; }, z.core.$strict>; workers: z.ZodNumber; packPass: z.ZodOptional<z.ZodObject<{ kept: z.ZodBoolean; reason: z.ZodString; cases: z.ZodNumber; }, z.core.$strict>>; elapsedMs: z.ZodNumber; }, z.core.$strict>;
export const copyOriginSchema: z.ZodObject<{ id: z.ZodString; checkpoint: z.ZodOptional<z.ZodString>; context: z.ZodOptional<z.ZodObject<{ viewport: z.ZodOptional<z.ZodObject<{ width: z.ZodNumber; height: z.ZodNumber; }, z.core.$strict>>; container: z.ZodOptional<z.ZodOptional<z.ZodObject<{ width: z.ZodNumber; height: z.ZodOptional<z.ZodNumber>; }, z.core.$strict>>>; theme: z.ZodOptional<z.ZodEnum<{ light: 'light'; dark: 'dark'; "high-contrast": 'high-contrast'; }>>; pointer: z.ZodOptional<z.ZodOptional<z.ZodEnum<{ coarse: 'coarse'; fine: 'fine'; }>>>; reducedMotion: z.ZodOptional<z.ZodEnum<{ "no-preference": 'no-preference'; reduce: 'reduce'; }>>; motion: z.ZodOptional<z.ZodEnum<{ natural: 'natural'; settled: 'settled'; }>>; themeMedia: z.ZodOptional<z.ZodOptional<z.ZodLiteral<'browser-default'>>>; locale: z.ZodOptional<z.ZodString>; }, z.core.$strict>>; target: z.ZodOptional<z.ZodObject<{ role: z.ZodUnion<readonly [z.ZodString, z.ZodArray<z.ZodString>]>; name: z.ZodOptional<z.ZodString>; nameStartsWith: z.ZodOptional<z.ZodString>; nameContains: z.ZodOptional<z.ZodString>; }, z.core.$strict>>; }, z.core.$strict>;
export const copySourceRecordSchema: z.ZodObject<{ pattern: z.ZodString; name: z.ZodString; status: z.ZodEnum<{ complete: 'complete'; draft: 'draft'; }>; lifecycle: z.ZodOptional<z.ZodEnum<{ deprecated: 'deprecated'; stable: 'stable'; preview: 'preview'; }>>; replacedBy: z.ZodOptional<z.ZodString>; editedInPlace: z.ZodBoolean; origin: z.ZodObject<{ id: z.ZodString; checkpoint: z.ZodOptional<z.ZodString>; context: z.ZodOptional<z.ZodObject<{ viewport: z.ZodOptional<z.ZodObject<{ width: z.ZodNumber; height: z.ZodNumber; }, z.core.$strict>>; container: z.ZodOptional<z.ZodOptional<z.ZodObject<{ width: z.ZodNumber; height: z.ZodOptional<z.ZodNumber>; }, z.core.$strict>>>; theme: z.ZodOptional<z.ZodEnum<{ light: 'light'; dark: 'dark'; "high-contrast": 'high-contrast'; }>>; pointer: z.ZodOptional<z.ZodOptional<z.ZodEnum<{ coarse: 'coarse'; fine: 'fine'; }>>>; reducedMotion: z.ZodOptional<z.ZodEnum<{ "no-preference": 'no-preference'; reduce: 'reduce'; }>>; motion: z.ZodOptional<z.ZodEnum<{ natural: 'natural'; settled: 'settled'; }>>; themeMedia: z.ZodOptional<z.ZodOptional<z.ZodLiteral<'browser-default'>>>; locale: z.ZodOptional<z.ZodString>; }, z.core.$strict>>; target: z.ZodOptional<z.ZodObject<{ role: z.ZodUnion<readonly [z.ZodString, z.ZodArray<z.ZodString>]>; name: z.ZodOptional<z.ZodString>; nameStartsWith: z.ZodOptional<z.ZodString>; nameContains: z.ZodOptional<z.ZodString>; }, z.core.$strict>>; }, z.core.$strict>; dependencies: z.ZodArray<z.ZodString>; tokens: z.ZodArray<z.ZodString>; themeStylesheet: z.ZodOptional<z.ZodString>; stripped: z.ZodArray<z.ZodObject<{ kind: z.ZodEnum<{ script: 'script'; handler: 'handler'; "bound-data": 'bound-data'; "unmanifested-element": 'unmanifested-element'; }>; count: z.ZodNumber; detail: z.ZodOptional<z.ZodString>; }, z.core.$strict>>; setup: z.ZodOptional<z.ZodString>; contexts: z.ZodOptional<z.ZodObject<{ viewport: z.ZodOptional<z.ZodObject<{ minWidth: z.ZodOptional<z.ZodNumber>; maxWidth: z.ZodOptional<z.ZodNumber>; minHeight: z.ZodOptional<z.ZodNumber>; maxHeight: z.ZodOptional<z.ZodNumber>; }, z.core.$strict>>; themes: z.ZodOptional<z.ZodArray<z.ZodEnum<{ light: 'light'; dark: 'dark'; "high-contrast": 'high-contrast'; }>>>; reason: z.ZodString; }, z.core.$strict>>; revision: z.ZodString; fingerprint: z.ZodString; changeNote: z.ZodOptional<z.ZodString>; }, z.core.$strict>;
export const coverageRequestSchema: z.ZodObject<{ component: z.ZodOptional<z.ZodString>; pattern: z.ZodOptional<z.ZodString>; filter: z.ZodOptional<z.ZodObject<{ ids: z.ZodOptional<z.ZodArray<z.ZodString>>; file: z.ZodOptional<z.ZodString>; tags: z.ZodOptional<z.ZodArray<z.ZodString>>; match: z.ZodOptional<z.ZodString>; kind: z.ZodOptional<z.ZodArray<z.ZodEnum<{ story: 'story'; gate: 'gate'; native: 'native'; }>>>; pattern: z.ZodOptional<z.ZodString>; }, z.core.$strict>>; obligations: z.ZodOptional<z.ZodEnum<{ "schema-partitions@1": 'schema-partitions@1'; "jobs@1": 'jobs@1'; }>>; captures: z.ZodOptional<z.ZodString>; timeoutMs: z.ZodOptional<z.ZodNumber>; workers: z.ZodOptional<z.ZodNumber>; }, z.core.$strict>;
export const coverageRunSchema: z.ZodObject<{ obligations: z.ZodString; complete: z.ZodBoolean; components: z.ZodArray<z.ZodObject<{ tag: z.ZodString; sources: z.ZodArray<z.ZodString>; cases: z.ZodNumber; obligations: z.ZodArray<z.ZodObject<{ id: z.ZodString; kind: z.ZodEnum<{ default: 'default'; property: 'property'; slot: 'slot'; event: 'event'; command: 'command'; form: 'form'; }>; level: z.ZodEnum<{ verified: 'verified'; asserted: 'asserted'; represented: 'represented'; missing: 'missing'; unknown: 'unknown'; }>; evidence: z.ZodArray<z.ZodObject<{ specimen: z.ZodString; checkpoint: z.ZodString; target: z.ZodString; expectations: z.ZodOptional<z.ZodArray<z.ZodString>>; }, z.core.$strict>>; evidenceCount: z.ZodNumber; reason: z.ZodOptional<z.ZodString>; waiver: z.ZodOptional<z.ZodString>; }, z.core.$strict>>; counts: z.ZodObject<{ verified: z.ZodNumber; asserted: z.ZodNumber; represented: z.ZodNumber; missing: z.ZodNumber; unknown: z.ZodNumber; }, z.core.$strict>; openEnded: z.ZodArray<z.ZodString>; unknownToSchema: z.ZodArray<z.ZodString>; jobs: z.ZodOptional<z.ZodObject<{ reachedBy: z.ZodArray<z.ZodObject<{ key: z.ZodString; name: z.ZodString; step: z.ZodNumber; }, z.core.$strict>>; unreached: z.ZodArray<z.ZodString>; reason: z.ZodOptional<z.ZodString>; }, z.core.$strict>>; }, z.core.$strict>>; counts: z.ZodObject<{ verified: z.ZodNumber; asserted: z.ZodNumber; represented: z.ZodNumber; missing: z.ZodNumber; unknown: z.ZodNumber; }, z.core.$strict>; waived: z.ZodNumber; waivers: z.ZodObject<{ version: z.ZodNullable<z.ZodString>; unused: z.ZodArray<z.ZodObject<{ component: z.ZodString; obligation: z.ZodString; reason: z.ZodString; }, z.core.$strict>>; }, z.core.$strict>; invalidClaims: z.ZodArray<z.ZodObject<{ specimen: z.ZodString; target: z.ZodString; obligation: z.ZodString; reason: z.ZodString; }, z.core.$strict>>; guides: z.ZodOptional<z.ZodObject<{ obligations: z.ZodString; complete: z.ZodBoolean; statements: z.ZodArray<z.ZodObject<{ id: z.ZodString; kind: z.ZodEnum<{ a11y: 'a11y'; usage: 'usage'; rule: 'rule'; }>; tag: z.ZodOptional<z.ZodString>; file: z.ZodString; level: z.ZodEnum<{ verified: 'verified'; authored: 'authored'; }>; evidence: z.ZodArray<z.ZodObject<{ specimen: z.ZodString; checkpoint: z.ZodString; target: z.ZodString; expectations: z.ZodArray<z.ZodString>; }, z.core.$strict>>; evidenceCount: z.ZodNumber; }, z.core.$strict>>; counts: z.ZodObject<{ verified: z.ZodNumber; authored: z.ZodNumber; }, z.core.$strict>; invalidClaims: z.ZodArray<z.ZodObject<{ specimen: z.ZodString; target: z.ZodString; obligation: z.ZodString; reason: z.ZodString; }, z.core.$strict>>; }, z.core.$strict>>; patterns: z.ZodOptional<z.ZodObject<{ obligations: z.ZodLiteral<'patterns@1'>; complete: z.ZodBoolean; reason: z.ZodOptional<z.ZodString>; implementations: z.ZodArray<z.ZodObject<{ patternLibrary: z.ZodString; pattern: z.ZodString; kind: z.ZodEnum<{ component: 'component'; copy: 'copy'; case: 'case'; }>; tag: z.ZodOptional<z.ZodString>; name: z.ZodOptional<z.ZodString>; case: z.ZodOptional<z.ZodString>; contexts: z.ZodOptional<z.ZodObject<{ viewport: z.ZodOptional<z.ZodObject<{ minWidth: z.ZodOptional<z.ZodNumber>; maxWidth: z.ZodOptional<z.ZodNumber>; minHeight: z.ZodOptional<z.ZodNumber>; maxHeight: z.ZodOptional<z.ZodNumber>; }, z.core.$strict>>; themes: z.ZodOptional<z.ZodArray<z.ZodEnum<{ light: 'light'; dark: 'dark'; "high-contrast": 'high-contrast'; }>>>; reason: z.ZodString; }, z.core.$strict>>; keep: z.ZodArray<z.ZodObject<{ id: z.ZodString; level: z.ZodEnum<{ verified: 'verified'; missing: 'missing'; "out-of-context": 'out-of-context'; ungated: 'ungated'; }>; reason: z.ZodOptional<z.ZodString>; }, z.core.$strict>>; }, z.core.$strict>>; counts: z.ZodObject<{ verified: z.ZodNumber; missing: z.ZodNumber; ungated: z.ZodNumber; 'out-of-context': z.ZodNumber; }, z.core.$strict>; }, z.core.$strict>>; cases: z.ZodObject<{ total: z.ZodNumber; passed: z.ZodNumber; failed: z.ZodArray<z.ZodObject<{ id: z.ZodString; message: z.ZodString; }, z.core.$strict>>; skipped: z.ZodNumber; }, z.core.$strict>; workers: z.ZodNumber; elapsedMs: z.ZodNumber; }, z.core.$strict>;
export const decisionActorSchema: z.ZodObject<{ kind: z.ZodEnum<{ person: 'person'; panel: 'panel'; script: 'script'; test: 'test'; }>; id: z.ZodOptional<z.ZodString>; channel: z.ZodOptional<z.ZodEnum<{ "review-page": 'review-page'; cli: 'cli'; "mcp-relay": 'mcp-relay'; }>>; reviewers: z.ZodOptional<z.ZodArray<z.ZodString>>; split: z.ZodOptional<z.ZodString>; }, z.core.$strict>;
export const decisionAnswerEntrySchema: z.ZodObject<{ item: z.ZodString; kind: z.ZodOptional<z.ZodEnum<{ changed: 'changed'; "insufficient-evidence": 'insufficient-evidence'; "incomplete-check": 'incomplete-check'; }>>; id: z.ZodOptional<z.ZodString>; ids: z.ZodOptional<z.ZodArray<z.ZodString>>; check: z.ZodOptional<z.ZodString>; cause: z.ZodOptional<z.ZodObject<{ channel: z.ZodEnum<{ dom: 'dom'; a11y: 'a11y'; layout: 'layout'; styles: 'styles'; state: 'state'; events: 'events'; }>; target: z.ZodOptional<z.ZodString>; property: z.ZodOptional<z.ZodString>; left: z.ZodOptional<z.ZodUnknown>; right: z.ZodOptional<z.ZodUnknown>; }, z.core.$strict>>; fingerprint: z.ZodString; }, z.core.$strict>;
export const decisionCheckRequestSchema: z.ZodObject<{ files: z.ZodOptional<z.ZodArray<z.ZodString>>; specimens: z.ZodOptional<z.ZodArray<z.ZodString>>; tokens: z.ZodOptional<z.ZodArray<z.ZodString>>; }, z.core.$strict>;
export const decisionCheckResultSchema: z.ZodObject<{ decisions: z.ZodArray<z.ZodObject<{ decision: z.ZodString; question: z.ZodString; chosen: z.ZodString; reason: z.ZodString; supersedes: z.ZodOptional<z.ZodString>; matched: z.ZodObject<{ files: z.ZodOptional<z.ZodArray<z.ZodString>>; specimens: z.ZodOptional<z.ZodArray<z.ZodString>>; tokens: z.ZodOptional<z.ZodArray<z.ZodString>>; }, z.core.$strict>; }, z.core.$strict>>; }, z.core.$strict>;
export const decisionDiscardExportSchema: z.ZodObject<{ module: z.ZodString; exportName: z.ZodString; }, z.core.$strict>;
export const decisionDiscardRequestSchema: z.ZodObject<{ decision: z.ZodString; variants: z.ZodArray<z.ZodString>; }, z.core.$strict>;
export const decisionDiscardResultSchema: z.ZodObject<{ discarded: z.ZodArray<z.ZodString>; kept: z.ZodArray<z.ZodString>; exports: z.ZodArray<z.ZodObject<{ module: z.ZodString; exportName: z.ZodString; }, z.core.$strict>>; revision: z.ZodNullable<z.ZodString>; }, z.core.$strict>;
export const decisionGetRequestSchema: z.ZodObject<{ decision: z.ZodString; }, z.core.$strict>;
export const decisionGetResultSchema: z.ZodUnion<readonly [z.ZodObject<{ decision: z.ZodString; id: z.ZodString; kind: z.ZodLiteral<'choice'>; slug: z.ZodString; status: z.ZodEnum<{ current: 'current'; superseded: 'superseded'; }>; question: z.ZodString; variants: z.ZodArray<z.ZodString>; chosen: z.ZodString; kept: z.ZodArray<z.ZodString>; discarded: z.ZodArray<z.ZodString>; discardedAt: z.ZodOptional<z.ZodRecord<z.ZodString, z.ZodString>>; reason: z.ZodString; evidence: z.ZodObject<{ set: z.ZodString; dir: z.ZodString; captures: z.ZodArray<z.ZodObject<{ key: z.ZodString; id: z.ZodString; status: z.ZodEnum<{ captured: 'captured'; unavailable: 'unavailable'; }>; hash: z.ZodNullable<z.ZodString>; checkpoint: z.ZodOptional<z.ZodString>; axe: z.ZodEnum<{ passed: 'passed'; warning: 'warning'; failed: 'failed'; "not-run": 'not-run'; }>; violations: z.ZodOptional<z.ZodArray<z.ZodString>>; screenshot: z.ZodNullable<z.ZodString>; reason: z.ZodOptional<z.ZodString>; }, z.core.$strict>>; }, z.core.$strict>; subjects: z.ZodObject<{ specimens: z.ZodOptional<z.ZodArray<z.ZodString>>; files: z.ZodOptional<z.ZodArray<z.ZodString>>; tokens: z.ZodOptional<z.ZodArray<z.ZodString>>; }, z.core.$strict>; answers: z.ZodOptional<z.ZodArray<z.ZodObject<{ item: z.ZodString; kind: z.ZodOptional<z.ZodEnum<{ changed: 'changed'; "insufficient-evidence": 'insufficient-evidence'; "incomplete-check": 'incomplete-check'; }>>; id: z.ZodOptional<z.ZodString>; ids: z.ZodOptional<z.ZodArray<z.ZodString>>; check: z.ZodOptional<z.ZodString>; cause: z.ZodOptional<z.ZodObject<{ channel: z.ZodEnum<{ dom: 'dom'; a11y: 'a11y'; layout: 'layout'; styles: 'styles'; state: 'state'; events: 'events'; }>; target: z.ZodOptional<z.ZodString>; property: z.ZodOptional<z.ZodString>; left: z.ZodOptional<z.ZodUnknown>; right: z.ZodOptional<z.ZodUnknown>; }, z.core.$strict>>; fingerprint: z.ZodString; }, z.core.$strict>>>; supersedes: z.ZodOptional<z.ZodString>; decidedAt: z.ZodString; decidedBy: z.ZodObject<{ kind: z.ZodEnum<{ person: 'person'; panel: 'panel'; script: 'script'; test: 'test'; }>; id: z.ZodOptional<z.ZodString>; channel: z.ZodOptional<z.ZodEnum<{ "review-page": 'review-page'; cli: 'cli'; "mcp-relay": 'mcp-relay'; }>>; reviewers: z.ZodOptional<z.ZodArray<z.ZodString>>; split: z.ZodOptional<z.ZodString>; }, z.core.$strict>; }, z.core.$strict>, z.ZodObject<{ decision: z.ZodString; id: z.ZodString; kind: z.ZodLiteral<'answer'>; slug: z.ZodOptional<z.ZodString>; question: z.ZodOptional<z.ZodString>; chosen: z.ZodEnum<{ accept: 'accept'; reject: 'reject'; }>; reason: z.ZodString; answers: z.ZodArray<z.ZodObject<{ item: z.ZodString; kind: z.ZodOptional<z.ZodEnum<{ changed: 'changed'; "insufficient-evidence": 'insufficient-evidence'; "incomplete-check": 'incomplete-check'; }>>; id: z.ZodOptional<z.ZodString>; ids: z.ZodOptional<z.ZodArray<z.ZodString>>; check: z.ZodOptional<z.ZodString>; cause: z.ZodOptional<z.ZodObject<{ channel: z.ZodEnum<{ dom: 'dom'; a11y: 'a11y'; layout: 'layout'; styles: 'styles'; state: 'state'; events: 'events'; }>; target: z.ZodOptional<z.ZodString>; property: z.ZodOptional<z.ZodString>; left: z.ZodOptional<z.ZodUnknown>; right: z.ZodOptional<z.ZodUnknown>; }, z.core.$strict>>; fingerprint: z.ZodString; }, z.core.$strict>>; provisional: z.ZodOptional<z.ZodLiteral<true>>; withdrawn: z.ZodOptional<z.ZodLiteral<true>>; withdrawnAt: z.ZodOptional<z.ZodString>; withdrawnReason: z.ZodOptional<z.ZodString>; decidedAt: z.ZodString; decidedBy: z.ZodObject<{ kind: z.ZodEnum<{ person: 'person'; panel: 'panel'; script: 'script'; test: 'test'; }>; id: z.ZodOptional<z.ZodString>; channel: z.ZodOptional<z.ZodEnum<{ "review-page": 'review-page'; cli: 'cli'; "mcp-relay": 'mcp-relay'; }>>; reviewers: z.ZodOptional<z.ZodArray<z.ZodString>>; split: z.ZodOptional<z.ZodString>; }, z.core.$strict>; }, z.core.$strict>, z.ZodObject<{ decision: z.ZodString; id: z.ZodString; kind: z.ZodLiteral<'card'>; card: z.ZodString; question: z.ZodString; chosen: z.ZodEnum<{ reject: 'reject'; approve: 'approve'; "request-changes": 'request-changes'; defer: 'defer'; }>; reason: z.ZodString; refusalScope: z.ZodOptional<z.ZodEnum<{ unsafe: 'unsafe'; "wrong-for-context": 'wrong-for-context'; "not-a-priority": 'not-a-priority'; }>>; regressionAccepted: z.ZodOptional<z.ZodBoolean>; meantToFix: z.ZodOptional<z.ZodObject<{ job: z.ZodString; target: z.ZodString; }, z.core.$strict>>; supersedes: z.ZodOptional<z.ZodString>; remediation: z.ZodOptional<z.ZodString>; changeSignature: z.ZodOptional<z.ZodString>; appliedPatterns: z.ZodOptional<z.ZodArray<z.ZodString>>; patternDigests: z.ZodOptional<z.ZodRecord<z.ZodString, z.ZodString>>; decidedAt: z.ZodString; decidedBy: z.ZodObject<{ kind: z.ZodEnum<{ person: 'person'; panel: 'panel'; script: 'script'; test: 'test'; }>; id: z.ZodOptional<z.ZodString>; channel: z.ZodOptional<z.ZodEnum<{ "review-page": 'review-page'; cli: 'cli'; "mcp-relay": 'mcp-relay'; }>>; reviewers: z.ZodOptional<z.ZodArray<z.ZodString>>; split: z.ZodOptional<z.ZodString>; }, z.core.$strict>; }, z.core.$strict>]>;
export const decisionListRequestSchema: z.ZodObject<{ kind: z.ZodOptional<z.ZodEnum<{ answer: 'answer'; card: 'card'; choice: 'choice'; all: 'all'; }>>; released: z.ZodOptional<z.ZodBoolean>; limit: z.ZodOptional<z.ZodNumber>; after: z.ZodOptional<z.ZodString>; }, z.core.$strict>;
export const decisionListResultSchema: z.ZodObject<{ decisions: z.ZodArray<z.ZodObject<{ decision: z.ZodString; question: z.ZodString; chosen: z.ZodString; stale: z.ZodArray<z.ZodString>; kind: z.ZodOptional<z.ZodEnum<{ answer: 'answer'; card: 'card'; choice: 'choice'; }>>; card: z.ZodOptional<z.ZodString>; released: z.ZodOptional<z.ZodBoolean>; release: z.ZodOptional<z.ZodString>; refusalScope: z.ZodOptional<z.ZodEnum<{ unsafe: 'unsafe'; "wrong-for-context": 'wrong-for-context'; "not-a-priority": 'not-a-priority'; }>>; meantToFix: z.ZodOptional<z.ZodObject<{ job: z.ZodString; target: z.ZodString; }, z.core.$strict>>; }, z.core.$strict>>; undecided: z.ZodArray<z.ZodObject<{ set: z.ZodString; ids: z.ZodArray<z.ZodString>; }, z.core.$strict>>; total: z.ZodOptional<z.ZodNumber>; next: z.ZodOptional<z.ZodString>; }, z.core.$strict>;
export const decisionRecordRequestSchema: z.ZodObject<{ slug: z.ZodOptional<z.ZodString>; question: z.ZodOptional<z.ZodString>; set: z.ZodOptional<z.ZodString>; supersedes: z.ZodOptional<z.ZodUnion<readonly [z.ZodString, z.ZodArray<z.ZodString>]>>; items: z.ZodOptional<z.ZodArray<z.ZodString>>; card: z.ZodOptional<z.ZodString>; cards: z.ZodOptional<z.ZodArray<z.ZodString>>; chosen: z.ZodString; reason: z.ZodOptional<z.ZodString>; subjects: z.ZodOptional<z.ZodObject<{ specimens: z.ZodOptional<z.ZodArray<z.ZodString>>; files: z.ZodOptional<z.ZodArray<z.ZodString>>; tokens: z.ZodOptional<z.ZodArray<z.ZodString>>; }, z.core.$strict>>; refusalScope: z.ZodOptional<z.ZodEnum<{ unsafe: 'unsafe'; "wrong-for-context": 'wrong-for-context'; "not-a-priority": 'not-a-priority'; }>>; regressionAccepted: z.ZodOptional<z.ZodBoolean>; meantToFix: z.ZodOptional<z.ZodObject<{ job: z.ZodString; target: z.ZodString; }, z.core.$strict>>; remediation: z.ZodOptional<z.ZodString>; provisional: z.ZodOptional<z.ZodBoolean>; panel: z.ZodOptional<z.ZodObject<{ reviewers: z.ZodArray<z.ZodString>; split: z.ZodString; }, z.core.$strict>>; changeAuthor: z.ZodOptional<z.ZodString>; }, z.core.$strict>;
export const decisionRecordResultSchema: z.ZodUnion<readonly [z.ZodObject<{ decision: z.ZodString; kind: z.ZodEnum<{ answer: 'answer'; card: 'card'; choice: 'choice'; }>; path: z.ZodString; chosen: z.ZodString; card: z.ZodOptional<z.ZodString>; kept: z.ZodOptional<z.ZodArray<z.ZodString>>; supersedes: z.ZodOptional<z.ZodString>; superseded: z.ZodOptional<z.ZodString>; answers: z.ZodOptional<z.ZodArray<z.ZodObject<{ item: z.ZodString; kind: z.ZodOptional<z.ZodEnum<{ changed: 'changed'; "insufficient-evidence": 'insufficient-evidence'; "incomplete-check": 'incomplete-check'; }>>; id: z.ZodOptional<z.ZodString>; ids: z.ZodOptional<z.ZodArray<z.ZodString>>; check: z.ZodOptional<z.ZodString>; cause: z.ZodOptional<z.ZodObject<{ channel: z.ZodEnum<{ dom: 'dom'; a11y: 'a11y'; layout: 'layout'; styles: 'styles'; state: 'state'; events: 'events'; }>; target: z.ZodOptional<z.ZodString>; property: z.ZodOptional<z.ZodString>; left: z.ZodOptional<z.ZodUnknown>; right: z.ZodOptional<z.ZodUnknown>; }, z.core.$strict>>; fingerprint: z.ZodString; }, z.core.$strict>>>; evidence: z.ZodOptional<z.ZodObject<{ set: z.ZodString; dir: z.ZodString; }, z.core.$strict>>; evidenceDir: z.ZodOptional<z.ZodString>; subjects: z.ZodOptional<z.ZodObject<{ specimens: z.ZodOptional<z.ZodArray<z.ZodString>>; files: z.ZodOptional<z.ZodArray<z.ZodString>>; tokens: z.ZodOptional<z.ZodArray<z.ZodString>>; }, z.core.$strict>>; refusalScope: z.ZodOptional<z.ZodEnum<{ unsafe: 'unsafe'; "wrong-for-context": 'wrong-for-context'; "not-a-priority": 'not-a-priority'; }>>; regressionAccepted: z.ZodOptional<z.ZodBoolean>; meantToFix: z.ZodOptional<z.ZodObject<{ job: z.ZodString; target: z.ZodString; }, z.core.$strict>>; appliedPatterns: z.ZodOptional<z.ZodArray<z.ZodString>>; provisional: z.ZodOptional<z.ZodLiteral<true>>; }, z.core.$strict>, z.ZodObject<{ decisions: z.ZodArray<z.ZodObject<{ decision: z.ZodString; kind: z.ZodEnum<{ answer: 'answer'; card: 'card'; choice: 'choice'; }>; path: z.ZodString; chosen: z.ZodString; card: z.ZodOptional<z.ZodString>; kept: z.ZodOptional<z.ZodArray<z.ZodString>>; supersedes: z.ZodOptional<z.ZodString>; superseded: z.ZodOptional<z.ZodString>; answers: z.ZodOptional<z.ZodArray<z.ZodObject<{ item: z.ZodString; kind: z.ZodOptional<z.ZodEnum<{ changed: 'changed'; "insufficient-evidence": 'insufficient-evidence'; "incomplete-check": 'incomplete-check'; }>>; id: z.ZodOptional<z.ZodString>; ids: z.ZodOptional<z.ZodArray<z.ZodString>>; check: z.ZodOptional<z.ZodString>; cause: z.ZodOptional<z.ZodObject<{ channel: z.ZodEnum<{ dom: 'dom'; a11y: 'a11y'; layout: 'layout'; styles: 'styles'; state: 'state'; events: 'events'; }>; target: z.ZodOptional<z.ZodString>; property: z.ZodOptional<z.ZodString>; left: z.ZodOptional<z.ZodUnknown>; right: z.ZodOptional<z.ZodUnknown>; }, z.core.$strict>>; fingerprint: z.ZodString; }, z.core.$strict>>>; evidence: z.ZodOptional<z.ZodObject<{ set: z.ZodString; dir: z.ZodString; }, z.core.$strict>>; evidenceDir: z.ZodOptional<z.ZodString>; subjects: z.ZodOptional<z.ZodObject<{ specimens: z.ZodOptional<z.ZodArray<z.ZodString>>; files: z.ZodOptional<z.ZodArray<z.ZodString>>; tokens: z.ZodOptional<z.ZodArray<z.ZodString>>; }, z.core.$strict>>; refusalScope: z.ZodOptional<z.ZodEnum<{ unsafe: 'unsafe'; "wrong-for-context": 'wrong-for-context'; "not-a-priority": 'not-a-priority'; }>>; regressionAccepted: z.ZodOptional<z.ZodBoolean>; meantToFix: z.ZodOptional<z.ZodObject<{ job: z.ZodString; target: z.ZodString; }, z.core.$strict>>; appliedPatterns: z.ZodOptional<z.ZodArray<z.ZodString>>; provisional: z.ZodOptional<z.ZodLiteral<true>>; }, z.core.$strict>>; }, z.core.$strict>]>;
export const decisionRecordSingleResultSchema: z.ZodObject<{ decision: z.ZodString; kind: z.ZodEnum<{ answer: 'answer'; card: 'card'; choice: 'choice'; }>; path: z.ZodString; chosen: z.ZodString; card: z.ZodOptional<z.ZodString>; kept: z.ZodOptional<z.ZodArray<z.ZodString>>; supersedes: z.ZodOptional<z.ZodString>; superseded: z.ZodOptional<z.ZodString>; answers: z.ZodOptional<z.ZodArray<z.ZodObject<{ item: z.ZodString; kind: z.ZodOptional<z.ZodEnum<{ changed: 'changed'; "insufficient-evidence": 'insufficient-evidence'; "incomplete-check": 'incomplete-check'; }>>; id: z.ZodOptional<z.ZodString>; ids: z.ZodOptional<z.ZodArray<z.ZodString>>; check: z.ZodOptional<z.ZodString>; cause: z.ZodOptional<z.ZodObject<{ channel: z.ZodEnum<{ dom: 'dom'; a11y: 'a11y'; layout: 'layout'; styles: 'styles'; state: 'state'; events: 'events'; }>; target: z.ZodOptional<z.ZodString>; property: z.ZodOptional<z.ZodString>; left: z.ZodOptional<z.ZodUnknown>; right: z.ZodOptional<z.ZodUnknown>; }, z.core.$strict>>; fingerprint: z.ZodString; }, z.core.$strict>>>; evidence: z.ZodOptional<z.ZodObject<{ set: z.ZodString; dir: z.ZodString; }, z.core.$strict>>; evidenceDir: z.ZodOptional<z.ZodString>; subjects: z.ZodOptional<z.ZodObject<{ specimens: z.ZodOptional<z.ZodArray<z.ZodString>>; files: z.ZodOptional<z.ZodArray<z.ZodString>>; tokens: z.ZodOptional<z.ZodArray<z.ZodString>>; }, z.core.$strict>>; refusalScope: z.ZodOptional<z.ZodEnum<{ unsafe: 'unsafe'; "wrong-for-context": 'wrong-for-context'; "not-a-priority": 'not-a-priority'; }>>; regressionAccepted: z.ZodOptional<z.ZodBoolean>; meantToFix: z.ZodOptional<z.ZodObject<{ job: z.ZodString; target: z.ZodString; }, z.core.$strict>>; appliedPatterns: z.ZodOptional<z.ZodArray<z.ZodString>>; provisional: z.ZodOptional<z.ZodLiteral<true>>; }, z.core.$strict>;
export const decisionRestoreRequestSchema: z.ZodObject<{ decision: z.ZodString; variants: z.ZodArray<z.ZodString>; }, z.core.$strict>;
export const decisionRestoreResultSchema: z.ZodObject<{ kept: z.ZodArray<z.ZodString>; discarded: z.ZodArray<z.ZodString>; }, z.core.$strict>;
export const decisionSubjectsSchema: z.ZodObject<{ specimens: z.ZodOptional<z.ZodArray<z.ZodString>>; files: z.ZodOptional<z.ZodArray<z.ZodString>>; tokens: z.ZodOptional<z.ZodArray<z.ZodString>>; }, z.core.$strict>;
export const designCardListRequestSchema: z.ZodObject<{ scope: z.ZodOptional<z.ZodEnum<{ release: 'release'; guidance: 'guidance'; interface: 'interface'; all: 'all'; }>>; card: z.ZodOptional<z.ZodString>; status: z.ZodOptional<z.ZodEnum<{ open: 'open'; "changes-requested": 'changes-requested'; deferred: 'deferred'; withdrawn: 'withdrawn'; all: 'all'; }>>; severity: z.ZodOptional<z.ZodEnum<{ blocker: 'blocker'; major: 'major'; minor: 'minor'; }>>; includeProvisional: z.ZodOptional<z.ZodBoolean>; includeDecided: z.ZodOptional<z.ZodBoolean>; limit: z.ZodOptional<z.ZodNumber>; after: z.ZodOptional<z.ZodString>; }, z.core.$strict>;
export const designCardListResultSchema: z.ZodObject<{ page: z.ZodString; cards: z.ZodArray<z.ZodObject<{ card: z.ZodString; run: z.ZodOptional<z.ZodString>; what: z.ZodString; owner: z.ZodEnum<{ default: 'default'; company: 'company'; product: 'product'; }>; touches: z.ZodArray<z.ZodString>; severity: z.ZodEnum<{ blocker: 'blocker'; major: 'major'; minor: 'minor'; }>; visual: z.ZodObject<{ kind: z.ZodEnum<{ captures: 'captures'; transcript: 'transcript'; diff: 'diff'; }>; before: z.ZodOptional<z.ZodString>; after: z.ZodOptional<z.ZodString>; context: z.ZodOptional<z.ZodObject<{ state: z.ZodOptional<z.ZodString>; viewport: z.ZodOptional<z.ZodString>; theme: z.ZodOptional<z.ZodString>; modality: z.ZodOptional<z.ZodEnum<{ pointer: 'pointer'; keyboard: 'keyboard'; "screen-reader": 'screen-reader'; "low-vision": 'low-vision'; }>>; }, z.core.$strict>>; summary: z.ZodString; }, z.core.$strict>; why: z.ZodObject<{ findings: z.ZodArray<z.ZodObject<{ summary: z.ZodString; evidence: z.ZodEnum<{ observed: 'observed'; hypothesis: 'hypothesis'; }>; }, z.core.$strict>>; evidenceForBothSides: z.ZodOptional<z.ZodObject<{ for: z.ZodArray<z.ZodString>; against: z.ZodArray<z.ZodString>; }, z.core.$strict>>; reviewerCount: z.ZodNumber; split: z.ZodString; trigger: z.ZodEnum<{ "split-3-to-2": 'split-3-to-2'; "conflicts-recorded-decision": 'conflicts-recorded-decision'; "no-precedent": 'no-precedent'; "guidance-change": 'guidance-change'; "irreversible-or-default": 'irreversible-or-default'; "pre-ship-release": 'pre-ship-release'; "keep-waiver": 'keep-waiver'; }>; }, z.core.$strict>; effect: z.ZodObject<{ gatesBefore: z.ZodObject<{ passed: z.ZodNumber; failed: z.ZodNumber; }, z.core.$strict>; gatesAfter: z.ZodObject<{ passed: z.ZodNumber; failed: z.ZodNumber; }, z.core.$strict>; checksSummary: z.ZodOptional<z.ZodString>; regression: z.ZodBoolean; }, z.core.$strict>; risk: z.ZodObject<{ affects: z.ZodArray<z.ZodString>; undoable: z.ZodBoolean; }, z.core.$strict>; status: z.ZodEnum<{ approved: 'approved'; open: 'open'; provisional: 'provisional'; "changes-requested": 'changes-requested'; rejected: 'rejected'; deferred: 'deferred'; withdrawn: 'withdrawn'; }>; }, z.core.$strict>>; total: z.ZodNumber; more: z.ZodNumber; next: z.ZodOptional<z.ZodString>; unmeasured: z.ZodArray<z.ZodObject<{ area: z.ZodString; reason: z.ZodString; addToMeasure: z.ZodString; }, z.core.$strict>>; }, z.core.$strict>;
export const designCardRecordSchema: z.ZodObject<{ card: z.ZodString; run: z.ZodOptional<z.ZodString>; what: z.ZodString; owner: z.ZodEnum<{ default: 'default'; company: 'company'; product: 'product'; }>; touches: z.ZodArray<z.ZodString>; severity: z.ZodEnum<{ blocker: 'blocker'; major: 'major'; minor: 'minor'; }>; visual: z.ZodObject<{ kind: z.ZodEnum<{ captures: 'captures'; transcript: 'transcript'; diff: 'diff'; }>; before: z.ZodOptional<z.ZodString>; after: z.ZodOptional<z.ZodString>; context: z.ZodOptional<z.ZodObject<{ state: z.ZodOptional<z.ZodString>; viewport: z.ZodOptional<z.ZodString>; theme: z.ZodOptional<z.ZodString>; modality: z.ZodOptional<z.ZodEnum<{ pointer: 'pointer'; keyboard: 'keyboard'; "screen-reader": 'screen-reader'; "low-vision": 'low-vision'; }>>; }, z.core.$strict>>; summary: z.ZodString; }, z.core.$strict>; why: z.ZodObject<{ findings: z.ZodArray<z.ZodObject<{ summary: z.ZodString; evidence: z.ZodEnum<{ observed: 'observed'; hypothesis: 'hypothesis'; }>; }, z.core.$strict>>; evidenceForBothSides: z.ZodOptional<z.ZodObject<{ for: z.ZodArray<z.ZodString>; against: z.ZodArray<z.ZodString>; }, z.core.$strict>>; reviewerCount: z.ZodNumber; split: z.ZodString; trigger: z.ZodEnum<{ "split-3-to-2": 'split-3-to-2'; "conflicts-recorded-decision": 'conflicts-recorded-decision'; "no-precedent": 'no-precedent'; "guidance-change": 'guidance-change'; "irreversible-or-default": 'irreversible-or-default'; "pre-ship-release": 'pre-ship-release'; "keep-waiver": 'keep-waiver'; }>; }, z.core.$strict>; effect: z.ZodObject<{ gatesBefore: z.ZodObject<{ passed: z.ZodNumber; failed: z.ZodNumber; }, z.core.$strict>; gatesAfter: z.ZodObject<{ passed: z.ZodNumber; failed: z.ZodNumber; }, z.core.$strict>; checksSummary: z.ZodOptional<z.ZodString>; regression: z.ZodBoolean; }, z.core.$strict>; risk: z.ZodObject<{ affects: z.ZodArray<z.ZodString>; undoable: z.ZodBoolean; }, z.core.$strict>; status: z.ZodEnum<{ approved: 'approved'; open: 'open'; provisional: 'provisional'; "changes-requested": 'changes-requested'; rejected: 'rejected'; deferred: 'deferred'; withdrawn: 'withdrawn'; }>; scope: z.ZodEnum<{ release: 'release'; guidance: 'guidance'; interface: 'interface'; }>; changeSignature: z.ZodOptional<z.ZodString>; patternAction: z.ZodOptional<z.ZodUnion<readonly [z.ZodObject<{ kind: z.ZodLiteral<'fork'>; library: z.ZodString; pattern: z.ZodString; patternPath: z.ZodString; source: z.ZodOptional<z.ZodString>; bind: z.ZodOptional<z.ZodBoolean>; configPath: z.ZodOptional<z.ZodString>; }, z.core.$strict>, z.ZodObject<{ kind: z.ZodLiteral<'merge'>; library: z.ZodString; pattern: z.ZodString; patternPath: z.ZodString; upstreamLibrary: z.ZodString; upstreamPattern: z.ZodString; upstreamVersion: z.ZodString; upstreamDigests: z.ZodRecord<z.ZodString, z.ZodString>; upstreamPath: z.ZodString; localDigest: z.ZodOptional<z.ZodString>; configPath: z.ZodOptional<z.ZodString>; stagedPattern: z.ZodRecord<z.ZodString, z.ZodUnknown>; }, z.core.$strict>]>>; decision: z.ZodOptional<z.ZodString>; createdAt: z.ZodOptional<z.ZodString>; }, z.core.$strict>;
export const designCardSummarySchema: z.ZodObject<{ card: z.ZodString; run: z.ZodOptional<z.ZodString>; what: z.ZodString; owner: z.ZodEnum<{ default: 'default'; company: 'company'; product: 'product'; }>; touches: z.ZodArray<z.ZodString>; severity: z.ZodEnum<{ blocker: 'blocker'; major: 'major'; minor: 'minor'; }>; visual: z.ZodObject<{ kind: z.ZodEnum<{ captures: 'captures'; transcript: 'transcript'; diff: 'diff'; }>; before: z.ZodOptional<z.ZodString>; after: z.ZodOptional<z.ZodString>; context: z.ZodOptional<z.ZodObject<{ state: z.ZodOptional<z.ZodString>; viewport: z.ZodOptional<z.ZodString>; theme: z.ZodOptional<z.ZodString>; modality: z.ZodOptional<z.ZodEnum<{ pointer: 'pointer'; keyboard: 'keyboard'; "screen-reader": 'screen-reader'; "low-vision": 'low-vision'; }>>; }, z.core.$strict>>; summary: z.ZodString; }, z.core.$strict>; why: z.ZodObject<{ findings: z.ZodArray<z.ZodObject<{ summary: z.ZodString; evidence: z.ZodEnum<{ observed: 'observed'; hypothesis: 'hypothesis'; }>; }, z.core.$strict>>; evidenceForBothSides: z.ZodOptional<z.ZodObject<{ for: z.ZodArray<z.ZodString>; against: z.ZodArray<z.ZodString>; }, z.core.$strict>>; reviewerCount: z.ZodNumber; split: z.ZodString; trigger: z.ZodEnum<{ "split-3-to-2": 'split-3-to-2'; "conflicts-recorded-decision": 'conflicts-recorded-decision'; "no-precedent": 'no-precedent'; "guidance-change": 'guidance-change'; "irreversible-or-default": 'irreversible-or-default'; "pre-ship-release": 'pre-ship-release'; "keep-waiver": 'keep-waiver'; }>; }, z.core.$strict>; effect: z.ZodObject<{ gatesBefore: z.ZodObject<{ passed: z.ZodNumber; failed: z.ZodNumber; }, z.core.$strict>; gatesAfter: z.ZodObject<{ passed: z.ZodNumber; failed: z.ZodNumber; }, z.core.$strict>; checksSummary: z.ZodOptional<z.ZodString>; regression: z.ZodBoolean; }, z.core.$strict>; risk: z.ZodObject<{ affects: z.ZodArray<z.ZodString>; undoable: z.ZodBoolean; }, z.core.$strict>; status: z.ZodEnum<{ approved: 'approved'; open: 'open'; provisional: 'provisional'; "changes-requested": 'changes-requested'; rejected: 'rejected'; deferred: 'deferred'; withdrawn: 'withdrawn'; }>; }, z.core.$strict>;
export const designObserveMetricsSchema: z.ZodObject<{ runs: z.ZodNumber; completionRate: z.ZodNumber; unexpectedFailures: z.ZodNumber; repeats: z.ZodNumber; outsideSteps: z.ZodNumber; before: z.ZodOptional<z.ZodObject<{ runs: z.ZodNumber; completionRate: z.ZodNumber; unexpectedFailures: z.ZodNumber; repeats: z.ZodNumber; outsideSteps: z.ZodNumber; }, z.core.$strict>>; }, z.core.$strict>;
export const designObserveMetricsSummarySchema: z.ZodObject<{ runs: z.ZodNumber; completionRate: z.ZodNumber; unexpectedFailures: z.ZodNumber; repeats: z.ZodNumber; outsideSteps: z.ZodNumber; }, z.core.$strict>;
export const designObserveRequestSchema: z.ZodObject<{ decision: z.ZodString; journal: z.ZodString; beforeJournal: z.ZodOptional<z.ZodString>; }, z.core.$strict>;
export const designObserveResultSchema: z.ZodObject<{ decision: z.ZodString; releasedAt: z.ZodString; meantToFix: z.ZodOptional<z.ZodObject<{ job: z.ZodString; target: z.ZodString; }, z.core.$strict>>; status: z.ZodEnum<{ improved: 'improved'; unchanged: 'unchanged'; regressed: 'regressed'; "insufficient-data": 'insufficient-data'; }>; metrics: z.ZodObject<{ runs: z.ZodNumber; completionRate: z.ZodNumber; unexpectedFailures: z.ZodNumber; repeats: z.ZodNumber; outsideSteps: z.ZodNumber; before: z.ZodOptional<z.ZodObject<{ runs: z.ZodNumber; completionRate: z.ZodNumber; unexpectedFailures: z.ZodNumber; repeats: z.ZodNumber; outsideSteps: z.ZodNumber; }, z.core.$strict>>; }, z.core.$strict>; note: z.ZodString; unmeasured: z.ZodArray<z.ZodObject<{ area: z.ZodString; reason: z.ZodString; addToMeasure: z.ZodString; }, z.core.$strict>>; }, z.core.$strict>;
export const designObserveStatusSchema: z.ZodEnum<{ improved: 'improved'; unchanged: 'unchanged'; regressed: 'regressed'; "insufficient-data": 'insufficient-data'; }>;
export const designReleaseManifestSchema: z.ZodObject<{ version: z.ZodLiteral<1>; release: z.ZodString; scope: z.ZodEnum<{ release: 'release'; guidance: 'guidance'; interface: 'interface'; all: 'all'; }>; releasedAt: z.ZodString; decisions: z.ZodArray<z.ZodString>; releasedBy: z.ZodObject<{ kind: z.ZodEnum<{ person: 'person'; test: 'test'; }>; id: z.ZodOptional<z.ZodString>; channel: z.ZodOptional<z.ZodEnum<{ "review-page": 'review-page'; cli: 'cli'; "mcp-relay": 'mcp-relay'; }>>; }, z.core.$strict>; }, z.core.$strict>;
export const designReleaseRequestSchema: z.ZodObject<{ release: z.ZodString; decisions: z.ZodArray<z.ZodString>; scope: z.ZodOptional<z.ZodEnum<{ release: 'release'; guidance: 'guidance'; interface: 'interface'; all: 'all'; }>>; releasedAt: z.ZodOptional<z.ZodString>; }, z.core.$strict>;
export const designReleaseResultSchema: z.ZodObject<{ release: z.ZodString; manifestPath: z.ZodString; releasedAt: z.ZodString; decisions: z.ZodArray<z.ZodString>; nextSteps: z.ZodArray<z.ZodString>; unmeasured: z.ZodArray<z.ZodObject<{ area: z.ZodString; reason: z.ZodString; addToMeasure: z.ZodString; }, z.core.$strict>>; }, z.core.$strict>;
export const designStateEntrySchema: z.ZodObject<{ id: z.ZodString; command: z.ZodString; trigger: z.ZodString; pattern: z.ZodString; source: z.ZodEnum<{ default: 'default'; product: 'product'; copied: 'copied'; replaced: 'replaced'; }>; approvalStatus: z.ZodEnum<{ proposed: 'proposed'; approved: 'approved'; deprecated: 'deprecated'; }>; setup: z.ZodString; }, z.core.$strict>;
export const designStatesRequestSchema: z.ZodObject<{ commands: z.ZodOptional<z.ZodArray<z.ZodString>>; scenario: z.ZodOptional<z.ZodString>; consumer: z.ZodOptional<z.ZodString>; includeProposed: z.ZodOptional<z.ZodBoolean>; limit: z.ZodOptional<z.ZodNumber>; after: z.ZodOptional<z.ZodString>; }, z.core.$strict>;
export const designStatesResultSchema: z.ZodObject<{ defaultsVersion: z.ZodString; states: z.ZodArray<z.ZodObject<{ id: z.ZodString; command: z.ZodString; trigger: z.ZodString; pattern: z.ZodString; source: z.ZodEnum<{ default: 'default'; product: 'product'; copied: 'copied'; replaced: 'replaced'; }>; approvalStatus: z.ZodEnum<{ proposed: 'proposed'; approved: 'approved'; deprecated: 'deprecated'; }>; setup: z.ZodString; }, z.core.$strict>>; next: z.ZodOptional<z.ZodString>; nextSteps: z.ZodArray<z.ZodString>; unmeasured: z.ZodArray<z.ZodObject<{ area: z.ZodString; reason: z.ZodString; addToMeasure: z.ZodString; }, z.core.$strict>>; }, z.core.$strict>;
export const gateFailureSchema: z.ZodObject<{ stepId: z.ZodString; kind: z.ZodEnum<{ render: 'render'; a11y: 'a11y'; layout: 'layout'; event: 'event'; form: 'form'; validity: 'validity'; focus: 'focus'; target: 'target'; action: 'action'; }>; code: z.ZodOptional<z.ZodEnum<{ TARGET_NOT_FOUND: 'TARGET_NOT_FOUND'; TARGET_AMBIGUOUS: 'TARGET_AMBIGUOUS'; }>>; message: z.ZodString; }, z.core.$strict>;
export const gateOutcomeSchema: z.ZodObject<{ status: z.ZodEnum<{ passed: 'passed'; failed: 'failed'; "out-of-context": 'out-of-context'; }>; reason: z.ZodOptional<z.ZodString>; failures: z.ZodArray<z.ZodObject<{ stepId: z.ZodString; kind: z.ZodEnum<{ render: 'render'; a11y: 'a11y'; layout: 'layout'; event: 'event'; form: 'form'; validity: 'validity'; focus: 'focus'; target: 'target'; action: 'action'; }>; code: z.ZodOptional<z.ZodEnum<{ TARGET_NOT_FOUND: 'TARGET_NOT_FOUND'; TARGET_AMBIGUOUS: 'TARGET_AMBIGUOUS'; }>>; message: z.ZodString; }, z.core.$strict>>; }, z.core.$strict>;
export const gateRunSchema: z.ZodObject<{ id: z.ZodString; outcome: z.ZodObject<{ status: z.ZodEnum<{ passed: 'passed'; failed: 'failed'; "out-of-context": 'out-of-context'; }>; reason: z.ZodOptional<z.ZodString>; failures: z.ZodArray<z.ZodObject<{ stepId: z.ZodString; kind: z.ZodEnum<{ render: 'render'; a11y: 'a11y'; layout: 'layout'; event: 'event'; form: 'form'; validity: 'validity'; focus: 'focus'; target: 'target'; action: 'action'; }>; code: z.ZodOptional<z.ZodEnum<{ TARGET_NOT_FOUND: 'TARGET_NOT_FOUND'; TARGET_AMBIGUOUS: 'TARGET_AMBIGUOUS'; }>>; message: z.ZodString; }, z.core.$strict>>; }, z.core.$strict>; observation: z.ZodNullable<z.ZodObject<{ manifest: z.ZodObject<{ captureVersion: z.ZodString; normalizationVersion: z.ZodString; specimenId: z.ZodString; capturedUtc: z.ZodString; bench: z.ZodObject<{ name: z.ZodString; version: z.ZodString; plugins: z.ZodArray<z.ZodObject<{ id: z.ZodString; version: z.ZodNullable<z.ZodString>; }, z.core.$strict>>; }, z.core.$strict>; driver: z.ZodObject<{ name: z.ZodLiteral<'host'>; emulates: z.ZodArray<z.ZodString>; }, z.core.$strict>; checkpoint: z.ZodObject<{ name: z.ZodString; actionMode: z.ZodEnum<{ play: 'play'; none: 'none'; "real-input": 'real-input'; }>; ready: z.ZodObject<{ steps: z.ZodArray<z.ZodString>; outcome: z.ZodEnum<{ ready: 'ready'; "elements-undefined": 'elements-undefined'; }>; deadlineMs: z.ZodNumber; }, z.core.$strict>; baseline: z.ZodObject<{ clock: z.ZodUnion<readonly [z.ZodLiteral<'real'>, z.ZodObject<{ pinned: z.ZodString; }, z.core.$strict>]>; random: z.ZodObject<{ source: z.ZodLiteral<'seeded'>; seed: z.ZodNumber; }, z.core.$strict>; storage: z.ZodLiteral<'empty'>; }, z.core.$strict>; }, z.core.$strict>; source: z.ZodObject<{ revision: z.ZodNullable<z.ZodString>; digest: z.ZodString; dirty: z.ZodNullable<z.ZodBoolean>; }, z.core.$strict>; dependencies: z.ZodString; browser: z.ZodObject<{ name: z.ZodString; version: z.ZodString; platform: z.ZodString; build: z.ZodNullable<z.ZodString>; }, z.core.$strict>; job: z.ZodOptional<z.ZodObject<{ name: z.ZodString; step: z.ZodNumber; description: z.ZodString; }, z.core.$strict>>; set: z.ZodOptional<z.ZodString>; context: z.ZodObject<{ viewport: z.ZodObject<{ width: z.ZodNumber; height: z.ZodNumber; }, z.core.$strict>; container: z.ZodOptional<z.ZodObject<{ width: z.ZodNumber; height: z.ZodOptional<z.ZodNumber>; }, z.core.$strict>>; theme: z.ZodEnum<{ light: 'light'; dark: 'dark'; "high-contrast": 'high-contrast'; }>; locale: z.ZodString; pointer: z.ZodOptional<z.ZodEnum<{ coarse: 'coarse'; fine: 'fine'; }>>; reducedMotion: z.ZodEnum<{ "no-preference": 'no-preference'; reduce: 'reduce'; }>; motion: z.ZodEnum<{ natural: 'natural'; settled: 'settled'; }>; themeMedia: z.ZodOptional<z.ZodLiteral<'browser-default'>>; pixelRatio: z.ZodNumber; observed: z.ZodObject<{ width: z.ZodNumber; height: z.ZodNumber; media: z.ZodBoolean; colorScheme: z.ZodEnum<{ light: 'light'; dark: 'dark'; }>; contrast: z.ZodEnum<{ more: 'more'; less: 'less'; custom: 'custom'; "no-preference": 'no-preference'; }>; reducedMotion: z.ZodEnum<{ "no-preference": 'no-preference'; reduce: 'reduce'; }>; language: z.ZodString; devicePixelRatio: z.ZodNumber; }, z.core.$strict>; resources: z.ZodObject<{ fonts: z.ZodArray<z.ZodObject<{ family: z.ZodString; weight: z.ZodString; style: z.ZodString; status: z.ZodString; }, z.core.$strict>>; remote: z.ZodArray<z.ZodObject<{ url: z.ZodString; status: z.ZodNumber; }, z.core.$strict>>; }, z.core.$strict>; }, z.core.$strict>; }, z.core.$strict>; channels: z.ZodObject<{ dom: z.ZodObject<{ raw: z.ZodString; normalized: z.ZodString; }, z.core.$strict>; a11y: z.ZodObject<{ snapshot: z.ZodString; axe: z.ZodUnion<readonly [z.ZodLiteral<'not-run'>, z.ZodObject<{ status: z.ZodEnum<{ passed: 'passed'; warning: 'warning'; failed: 'failed'; "not-run": 'not-run'; }>; policy: z.ZodEnum<{ error: 'error'; todo: 'todo'; off: 'off'; disabled: 'disabled'; manual: 'manual'; }>; reason: z.ZodOptional<z.ZodString>; violations: z.ZodArray<z.ZodObject<{ id: z.ZodString; impact: z.ZodNullable<z.ZodString>; help: z.ZodString; targets: z.ZodArray<z.ZodString>; details: z.ZodArray<z.ZodString>; }, z.core.$strict>>; incomplete: z.ZodNumber; incompleteChecks: z.ZodArray<z.ZodObject<{ id: z.ZodString; impact: z.ZodNullable<z.ZodString>; help: z.ZodString; targets: z.ZodArray<z.ZodString>; details: z.ZodArray<z.ZodString>; }, z.core.$strict>>; exceptions: z.ZodArray<z.ZodObject<{ rule: z.ZodString; target: z.ZodString; reason: z.ZodString; matched: z.ZodArray<z.ZodString>; }, z.core.$strict>>; engine: z.ZodOptional<z.ZodString>; }, z.core.$strict>]>; }, z.core.$strict>; events: z.ZodObject<{ declared: z.ZodArray<z.ZodObject<{ type: z.ZodString; target: z.ZodOptional<z.ZodString>; }, z.core.$strict>>; history: z.ZodArray<z.ZodObject<{ type: z.ZodString; target: z.ZodNullable<z.ZodString>; step: z.ZodNullable<z.ZodString>; composed: z.ZodBoolean; bubbles: z.ZodBoolean; trusted: z.ZodBoolean; detail: z.ZodUnknown; }, z.core.$strict>>; }, z.core.$strict>; evidence: z.ZodObject<{ expectations: z.ZodArray<z.ZodObject<{ id: z.ZodString; kind: z.ZodEnum<{ play: 'play'; a11y: 'a11y'; layout: 'layout'; state: 'state'; event: 'event'; form: 'form'; validity: 'validity'; focus: 'focus'; }>; target: z.ZodNullable<z.ZodString>; event: z.ZodOptional<z.ZodString>; absent: z.ZodOptional<z.ZodBoolean>; detail: z.ZodOptional<z.ZodUnknown>; }, z.core.$strict>>; claims: z.ZodArray<z.ZodObject<{ target: z.ZodString; ref: z.ZodNullable<z.ZodString>; obligation: z.ZodString; checkpoint: z.ZodString; expectations: z.ZodArray<z.ZodString>; source: z.ZodEnum<{ play: 'play'; declared: 'declared'; }>; checked: z.ZodOptional<z.ZodBoolean>; }, z.core.$strict>>; commands: z.ZodArray<z.ZodString>; formData: z.ZodArray<z.ZodString>; validity: z.ZodArray<z.ZodString>; attributesSet: z.ZodArray<z.ZodString>; state: z.ZodOptional<z.ZodArray<z.ZodDiscriminatedUnion<[z.ZodObject<{ kind: z.ZodEnum<{ person: 'person'; script: 'script'; }>; tag: z.ZodString; element: z.ZodNumber; property: z.ZodString; before: z.ZodUnknown; after: z.ZodUnknown; assigned: z.ZodOptional<z.ZodUnknown>; siblings: z.ZodOptional<z.ZodRecord<z.ZodString, z.ZodObject<{ before: z.ZodUnknown; after: z.ZodUnknown; }, z.core.$strict>>>; events: z.ZodArray<z.ZodObject<{ type: z.ZodString; detail: z.ZodUnknown; }, z.core.$strict>>; form: z.ZodOptional<z.ZodObject<{ before: z.ZodArray<z.ZodUnknown>; after: z.ZodArray<z.ZodUnknown>; }, z.core.$strict>>; }, z.core.$strict>, z.ZodObject<{ kind: z.ZodLiteral<'claim'>; tag: z.ZodString; element: z.ZodNumber; property: z.ZodString; checked: z.ZodBoolean; }, z.core.$strict>], 'kind'>>>; }, z.core.$strict>; elements: z.ZodArray<z.ZodObject<{ ref: z.ZodString; tag: z.ZodString; attributes: z.ZodRecord<z.ZodString, z.ZodString>; box: z.ZodObject<{ x: z.ZodNumber; y: z.ZodNumber; width: z.ZodNumber; height: z.ZodNumber; }, z.core.$strict>; scroll: z.ZodObject<{ width: z.ZodNumber; height: z.ZodNumber; clientWidth: z.ZodNumber; clientHeight: z.ZodNumber; }, z.core.$strict>; styles: z.ZodRecord<z.ZodString, z.ZodString>; state: z.ZodRecord<z.ZodString, z.ZodUnion<readonly [z.ZodString, z.ZodNumber, z.ZodBoolean, z.ZodNull]>>; accessibility: z.ZodOptional<z.ZodObject<{ role: z.ZodString; name: z.ZodString; states: z.ZodOptional<z.ZodObject<{ checked: z.ZodOptional<z.ZodUnion<readonly [z.ZodBoolean, z.ZodLiteral<'mixed'>]>>; pressed: z.ZodOptional<z.ZodUnion<readonly [z.ZodBoolean, z.ZodLiteral<'mixed'>]>>; selected: z.ZodOptional<z.ZodBoolean>; expanded: z.ZodOptional<z.ZodBoolean>; disabled: z.ZodOptional<z.ZodBoolean>; invalid: z.ZodOptional<z.ZodUnion<readonly [z.ZodBoolean, z.ZodLiteral<'grammar'>, z.ZodLiteral<'spelling'>]>>; readonly: z.ZodOptional<z.ZodBoolean>; required: z.ZodOptional<z.ZodBoolean>; level: z.ZodOptional<z.ZodNumber>; }, z.core.$strict>>; }, z.core.$strict>>; }, z.core.$strict>>; console: z.ZodObject<{ errors: z.ZodArray<z.ZodString>; warnings: z.ZodArray<z.ZodString>; }, z.core.$strict>; visual: z.ZodObject<{ path: z.ZodNullable<z.ZodString>; }, z.core.$strict>; }, z.core.$strict>; completeness: z.ZodObject<{ dom: z.ZodObject<{ status: z.ZodEnum<{ complete: 'complete'; partial: 'partial'; unsupported: 'unsupported'; "not-requested": 'not-requested'; }>; scope: z.ZodString; reasons: z.ZodArray<z.ZodString>; }, z.core.$strict>; a11y: z.ZodObject<{ status: z.ZodEnum<{ complete: 'complete'; partial: 'partial'; unsupported: 'unsupported'; "not-requested": 'not-requested'; }>; scope: z.ZodString; reasons: z.ZodArray<z.ZodString>; }, z.core.$strict>; layout: z.ZodObject<{ status: z.ZodEnum<{ complete: 'complete'; partial: 'partial'; unsupported: 'unsupported'; "not-requested": 'not-requested'; }>; scope: z.ZodString; reasons: z.ZodArray<z.ZodString>; }, z.core.$strict>; styles: z.ZodObject<{ status: z.ZodEnum<{ complete: 'complete'; partial: 'partial'; unsupported: 'unsupported'; "not-requested": 'not-requested'; }>; scope: z.ZodString; reasons: z.ZodArray<z.ZodString>; }, z.core.$strict>; tokens: z.ZodObject<{ status: z.ZodEnum<{ complete: 'complete'; partial: 'partial'; unsupported: 'unsupported'; "not-requested": 'not-requested'; }>; scope: z.ZodString; reasons: z.ZodArray<z.ZodString>; }, z.core.$strict>; events: z.ZodObject<{ status: z.ZodEnum<{ complete: 'complete'; partial: 'partial'; unsupported: 'unsupported'; "not-requested": 'not-requested'; }>; scope: z.ZodString; reasons: z.ZodArray<z.ZodString>; }, z.core.$strict>; visual: z.ZodObject<{ status: z.ZodEnum<{ complete: 'complete'; partial: 'partial'; unsupported: 'unsupported'; "not-requested": 'not-requested'; }>; scope: z.ZodString; reasons: z.ZodArray<z.ZodString>; }, z.core.$strict>; }, z.core.$strict>; }, z.core.$strict>>; }, z.core.$strict>;
export const inspectRequestSchema: z.ZodObject<{ id: z.ZodString; context: z.ZodOptional<z.ZodObject<{ viewport: z.ZodOptional<z.ZodObject<{ width: z.ZodNumber; height: z.ZodNumber; }, z.core.$strict>>; container: z.ZodOptional<z.ZodOptional<z.ZodObject<{ width: z.ZodNumber; height: z.ZodOptional<z.ZodNumber>; }, z.core.$strict>>>; theme: z.ZodOptional<z.ZodEnum<{ light: 'light'; dark: 'dark'; "high-contrast": 'high-contrast'; }>>; pointer: z.ZodOptional<z.ZodOptional<z.ZodEnum<{ coarse: 'coarse'; fine: 'fine'; }>>>; reducedMotion: z.ZodOptional<z.ZodEnum<{ "no-preference": 'no-preference'; reduce: 'reduce'; }>>; motion: z.ZodOptional<z.ZodEnum<{ natural: 'natural'; settled: 'settled'; }>>; themeMedia: z.ZodOptional<z.ZodOptional<z.ZodLiteral<'browser-default'>>>; locale: z.ZodOptional<z.ZodString>; }, z.core.$strict>>; timeoutMs: z.ZodOptional<z.ZodNumber>; }, z.core.$strict>;
export const inspectResultSchema: z.ZodObject<{ id: z.ZodString; component: z.ZodNullable<z.ZodString>; schema: z.ZodNullable<z.ZodObject<{ tag: z.ZodString; sources: z.ZodArray<z.ZodString>; module: z.ZodOptional<z.ZodString>; properties: z.ZodArray<z.ZodObject<{ name: z.ZodString; type: z.ZodOptional<z.ZodString>; attribute: z.ZodOptional<z.ZodString>; values: z.ZodOptional<z.ZodArray<z.ZodUnion<readonly [z.ZodString, z.ZodNumber, z.ZodBoolean, z.ZodNull]>>>; default: z.ZodOptional<z.ZodString>; description: z.ZodOptional<z.ZodString>; }, z.core.$strict>>; attributes: z.ZodArray<z.ZodObject<{ name: z.ZodString; type: z.ZodOptional<z.ZodString>; attribute: z.ZodOptional<z.ZodString>; values: z.ZodOptional<z.ZodArray<z.ZodUnion<readonly [z.ZodString, z.ZodNumber, z.ZodBoolean, z.ZodNull]>>>; default: z.ZodOptional<z.ZodString>; description: z.ZodOptional<z.ZodString>; }, z.core.$strict>>; slots: z.ZodArray<z.ZodObject<{ name: z.ZodString; description: z.ZodOptional<z.ZodString>; }, z.core.$strict>>; events: z.ZodArray<z.ZodObject<{ name: z.ZodString; type: z.ZodOptional<z.ZodString>; description: z.ZodOptional<z.ZodString>; }, z.core.$strict>>; cssProperties: z.ZodArray<z.ZodObject<{ name: z.ZodString; default: z.ZodOptional<z.ZodString>; description: z.ZodOptional<z.ZodString>; }, z.core.$strict>>; commands: z.ZodArray<z.ZodObject<{ id: z.ZodString; label: z.ZodOptional<z.ZodString>; description: z.ZodOptional<z.ZodString>; }, z.core.$strict>>; unknown: z.ZodArray<z.ZodString>; }, z.core.$strict>>; args: z.ZodRecord<z.ZodString, z.ZodUnknown>; context: z.ZodObject<{ viewport: z.ZodObject<{ width: z.ZodNumber; height: z.ZodNumber; }, z.core.$strict>; container: z.ZodOptional<z.ZodObject<{ width: z.ZodNumber; height: z.ZodOptional<z.ZodNumber>; }, z.core.$strict>>; theme: z.ZodEnum<{ light: 'light'; dark: 'dark'; "high-contrast": 'high-contrast'; }>; locale: z.ZodString; pointer: z.ZodOptional<z.ZodEnum<{ coarse: 'coarse'; fine: 'fine'; }>>; reducedMotion: z.ZodEnum<{ "no-preference": 'no-preference'; reduce: 'reduce'; }>; motion: z.ZodEnum<{ natural: 'natural'; settled: 'settled'; }>; themeMedia: z.ZodOptional<z.ZodLiteral<'browser-default'>>; }, z.core.$strict>; story: z.ZodOptional<z.ZodObject<{ name: z.ZodString; tags: z.ZodArray<z.ZodString>; globals: z.ZodRecord<z.ZodString, z.ZodUnknown>; parameters: z.ZodRecord<z.ZodString, z.ZodUnknown>; play: z.ZodBoolean; decorators: z.ZodNumber; render: z.ZodEnum<{ default: 'default'; story: 'story'; meta: 'meta'; project: 'project'; }>; unsupported: z.ZodArray<z.ZodString>; projectPolicy: z.ZodNullable<z.ZodString>; }, z.core.$strict>>; limitations: z.ZodArray<z.ZodString>; plugins: z.ZodArray<z.ZodObject<{ id: z.ZodString; runners: z.ZodArray<z.ZodString>; themes: z.ZodArray<z.ZodString>; tokens: z.ZodNullable<z.ZodString>; }, z.core.$strict>>; }, z.core.$strict>;
export const jobCapturePointSchema: z.ZodObject<{ after: z.ZodString; name: z.ZodString; before: z.ZodOptional<z.ZodArray<z.ZodObject<{ action: z.ZodUnion<readonly [z.ZodObject<{ click: z.ZodString; }, z.core.$strict>, z.ZodObject<{ focus: z.ZodString; }, z.core.$strict>, z.ZodObject<{ hover: z.ZodString; }, z.core.$strict>, z.ZodObject<{ fill: z.ZodString; value: z.ZodString; }, z.core.$strict>, z.ZodObject<{ press: z.ZodString; target: z.ZodOptional<z.ZodString>; }, z.core.$strict>]>; }, z.core.$strict>>>; }, z.core.$strict>;
export const jobCaptureSelectionSchema: z.ZodUnion<readonly [z.ZodNumber, z.ZodObject<{ step: z.ZodNumber; name: z.ZodOptional<z.ZodString>; before: z.ZodOptional<z.ZodArray<z.ZodObject<{ action: z.ZodUnion<readonly [z.ZodObject<{ click: z.ZodString; }, z.core.$strict>, z.ZodObject<{ focus: z.ZodString; }, z.core.$strict>, z.ZodObject<{ hover: z.ZodString; }, z.core.$strict>, z.ZodObject<{ fill: z.ZodString; value: z.ZodString; }, z.core.$strict>, z.ZodObject<{ press: z.ZodString; target: z.ZodOptional<z.ZodString>; }, z.core.$strict>]>; }, z.core.$strict>>>; }, z.core.$strict>]>;
export const jobConfigSchema: z.ZodObject<{ scenario: z.ZodString; target: z.ZodString; runner: z.ZodOptional<z.ZodString>; pin: z.ZodOptional<z.ZodObject<{ clock: z.ZodOptional<z.ZodString>; }, z.core.$strict>>; captures: z.ZodArray<z.ZodObject<{ after: z.ZodString; name: z.ZodString; before: z.ZodOptional<z.ZodArray<z.ZodObject<{ action: z.ZodUnion<readonly [z.ZodObject<{ click: z.ZodString; }, z.core.$strict>, z.ZodObject<{ focus: z.ZodString; }, z.core.$strict>, z.ZodObject<{ hover: z.ZodString; }, z.core.$strict>, z.ZodObject<{ fill: z.ZodString; value: z.ZodString; }, z.core.$strict>, z.ZodObject<{ press: z.ZodString; target: z.ZodOptional<z.ZodString>; }, z.core.$strict>]>; }, z.core.$strict>>>; }, z.core.$strict>>; }, z.core.$strict>;
export const jobCreateRequestSchema: z.ZodObject<{ id: z.ZodString; title: z.ZodOptional<z.ZodString>; scenario: z.ZodString; module: z.ZodString; exportName: z.ZodString; target: z.ZodString; runner: z.ZodOptional<z.ZodString>; pin: z.ZodOptional<z.ZodObject<{ clock: z.ZodOptional<z.ZodString>; }, z.core.$strict>>; captures: z.ZodArray<z.ZodUnion<readonly [z.ZodNumber, z.ZodObject<{ step: z.ZodNumber; name: z.ZodOptional<z.ZodString>; before: z.ZodOptional<z.ZodArray<z.ZodObject<{ action: z.ZodUnion<readonly [z.ZodObject<{ click: z.ZodString; }, z.core.$strict>, z.ZodObject<{ focus: z.ZodString; }, z.core.$strict>, z.ZodObject<{ hover: z.ZodString; }, z.core.$strict>, z.ZodObject<{ fill: z.ZodString; value: z.ZodString; }, z.core.$strict>, z.ZodObject<{ press: z.ZodString; target: z.ZodOptional<z.ZodString>; }, z.core.$strict>]>; }, z.core.$strict>>>; }, z.core.$strict>]>>; }, z.core.$strict>;
export const jobCreateResultSchema: z.ZodObject<{ written: z.ZodString; entry: z.ZodObject<{ id: z.ZodString; title: z.ZodString; module: z.ZodString; exportName: z.ZodString; kind: z.ZodLiteral<'job'>; component: z.ZodOptional<z.ZodString>; themes: z.ZodOptional<z.ZodObject<{ supported: z.ZodArray<z.ZodEnum<{ light: 'light'; dark: 'dark'; "high-contrast": 'high-contrast'; }>>; basis: z.ZodLiteral<'declared'>; reason: z.ZodOptional<z.ZodString>; }, z.core.$strict>>; patternSetup: z.ZodOptional<z.ZodObject<{ library: z.ZodOptional<z.ZodString>; pattern: z.ZodString; setup: z.ZodString; }, z.core.$strict>>; contexts: z.ZodOptional<z.ZodObject<{ viewport: z.ZodOptional<z.ZodObject<{ minWidth: z.ZodOptional<z.ZodNumber>; maxWidth: z.ZodOptional<z.ZodNumber>; minHeight: z.ZodOptional<z.ZodNumber>; maxHeight: z.ZodOptional<z.ZodNumber>; }, z.core.$strict>>; themes: z.ZodOptional<z.ZodArray<z.ZodEnum<{ light: 'light'; dark: 'dark'; "high-contrast": 'high-contrast'; }>>>; reason: z.ZodString; }, z.core.$strict>>; job: z.ZodObject<{ scenario: z.ZodString; target: z.ZodString; runner: z.ZodOptional<z.ZodString>; pin: z.ZodOptional<z.ZodObject<{ clock: z.ZodOptional<z.ZodString>; }, z.core.$strict>>; captures: z.ZodArray<z.ZodObject<{ after: z.ZodString; name: z.ZodString; before: z.ZodOptional<z.ZodArray<z.ZodObject<{ action: z.ZodUnion<readonly [z.ZodObject<{ click: z.ZodString; }, z.core.$strict>, z.ZodObject<{ focus: z.ZodString; }, z.core.$strict>, z.ZodObject<{ hover: z.ZodString; }, z.core.$strict>, z.ZodObject<{ fill: z.ZodString; value: z.ZodString; }, z.core.$strict>, z.ZodObject<{ press: z.ZodString; target: z.ZodOptional<z.ZodString>; }, z.core.$strict>]>; }, z.core.$strict>>>; }, z.core.$strict>>; }, z.core.$strict>; }, z.core.$strict>; }, z.core.$strict>;
export const jobPinSchema: z.ZodObject<{ clock: z.ZodOptional<z.ZodString>; }, z.core.$strict>;
export const jobRunRequestSchema: z.ZodObject<{ id: z.ZodString; context: z.ZodOptional<z.ZodObject<{ viewport: z.ZodOptional<z.ZodObject<{ width: z.ZodNumber; height: z.ZodNumber; }, z.core.$strict>>; container: z.ZodOptional<z.ZodOptional<z.ZodObject<{ width: z.ZodNumber; height: z.ZodOptional<z.ZodNumber>; }, z.core.$strict>>>; theme: z.ZodOptional<z.ZodEnum<{ light: 'light'; dark: 'dark'; "high-contrast": 'high-contrast'; }>>; pointer: z.ZodOptional<z.ZodOptional<z.ZodEnum<{ coarse: 'coarse'; fine: 'fine'; }>>>; reducedMotion: z.ZodOptional<z.ZodEnum<{ "no-preference": 'no-preference'; reduce: 'reduce'; }>>; motion: z.ZodOptional<z.ZodEnum<{ natural: 'natural'; settled: 'settled'; }>>; themeMedia: z.ZodOptional<z.ZodOptional<z.ZodLiteral<'browser-default'>>>; locale: z.ZodOptional<z.ZodString>; }, z.core.$strict>>; label: z.ZodOptional<z.ZodString>; axe: z.ZodOptional<z.ZodBoolean>; timeoutMs: z.ZodOptional<z.ZodNumber>; pin: z.ZodOptional<z.ZodObject<{ clock: z.ZodOptional<z.ZodString>; }, z.core.$strict>>; scenario: z.ZodOptional<z.ZodObject<{ job: z.ZodString; name: z.ZodOptional<z.ZodString>; description: z.ZodOptional<z.ZodString>; fixture: z.ZodOptional<z.ZodUnknown>; steps: z.ZodArray<z.ZodObject<{ step: z.ZodNumber; command: z.ZodString; description: z.ZodOptional<z.ZodString>; input: z.ZodOptional<z.ZodRecord<z.ZodString, z.ZodUnknown>>; expect: z.ZodOptional<z.ZodUnknown>; continueOnFailure: z.ZodOptional<z.ZodBoolean>; }, z.core.$strict>>; }, z.core.$strict>>; }, z.core.$strict>;
export const jobRunSchema: z.ZodObject<{ set: z.ZodString; label: z.ZodNullable<z.ZodString>; id: z.ZodString; job: z.ZodString; scenario: z.ZodString; status: z.ZodEnum<{ passed: 'passed'; failed: 'failed'; }>; pinned: z.ZodObject<{ clock: z.ZodString; random: z.ZodLiteral<'seeded'>; }, z.core.$strict>; steps: z.ZodArray<z.ZodObject<{ step: z.ZodNumber; description: z.ZodOptional<z.ZodString>; command: z.ZodOptional<z.ZodString>; status: z.ZodEnum<{ passed: 'passed'; failed: 'failed'; skipped: 'skipped'; }>; error: z.ZodOptional<z.ZodString>; capture: z.ZodOptional<z.ZodObject<{ key: z.ZodString; name: z.ZodString; status: z.ZodEnum<{ captured: 'captured'; unchanged: 'unchanged'; "not-taken": 'not-taken'; }>; reason: z.ZodOptional<z.ZodString>; actions: z.ZodOptional<z.ZodNumber>; }, z.core.$strict>>; }, z.core.$strict>>; captures: z.ZodArray<z.ZodObject<{ key: z.ZodString; name: z.ZodString; step: z.ZodNumber; status: z.ZodEnum<{ captured: 'captured'; unchanged: 'unchanged'; "not-taken": 'not-taken'; }>; screenshot: z.ZodNullable<z.ZodString>; reason: z.ZodOptional<z.ZodString>; }, z.core.$strict>>; counts: z.ZodObject<{ captured: z.ZodNumber; unavailable: z.ZodNumber; axe: z.ZodObject<{ passed: z.ZodNumber; failed: z.ZodNumber; incomplete: z.ZodNumber; }, z.core.$strict>; }, z.core.$strict>; }, z.core.$strict>;
export const matrixRequestSchema: z.ZodObject<{ id: z.ZodString; axes: z.ZodObject<{ theme: z.ZodOptional<z.ZodArray<z.ZodEnum<{ light: 'light'; dark: 'dark'; "high-contrast": 'high-contrast'; }>>>; viewport: z.ZodOptional<z.ZodArray<z.ZodObject<{ width: z.ZodNumber; height: z.ZodNumber; }, z.core.$strict>>>; container: z.ZodOptional<z.ZodArray<z.ZodObject<{ width: z.ZodNumber; height: z.ZodOptional<z.ZodNumber>; }, z.core.$strict>>>; locale: z.ZodOptional<z.ZodArray<z.ZodString>>; reducedMotion: z.ZodOptional<z.ZodArray<z.ZodEnum<{ "no-preference": 'no-preference'; reduce: 'reduce'; }>>>; motion: z.ZodOptional<z.ZodArray<z.ZodEnum<{ natural: 'natural'; settled: 'settled'; }>>>; }, z.core.$strict>; checkpoint: z.ZodOptional<z.ZodString>; context: z.ZodOptional<z.ZodObject<{ viewport: z.ZodOptional<z.ZodObject<{ width: z.ZodNumber; height: z.ZodNumber; }, z.core.$strict>>; container: z.ZodOptional<z.ZodOptional<z.ZodObject<{ width: z.ZodNumber; height: z.ZodOptional<z.ZodNumber>; }, z.core.$strict>>>; theme: z.ZodOptional<z.ZodEnum<{ light: 'light'; dark: 'dark'; "high-contrast": 'high-contrast'; }>>; pointer: z.ZodOptional<z.ZodOptional<z.ZodEnum<{ coarse: 'coarse'; fine: 'fine'; }>>>; reducedMotion: z.ZodOptional<z.ZodEnum<{ "no-preference": 'no-preference'; reduce: 'reduce'; }>>; motion: z.ZodOptional<z.ZodEnum<{ natural: 'natural'; settled: 'settled'; }>>; themeMedia: z.ZodOptional<z.ZodOptional<z.ZodLiteral<'browser-default'>>>; locale: z.ZodOptional<z.ZodString>; }, z.core.$strict>>; timeoutMs: z.ZodOptional<z.ZodNumber>; workers: z.ZodOptional<z.ZodNumber>; observations: z.ZodOptional<z.ZodBoolean>; }, z.core.$strict>;
export const matrixRunSchema: z.ZodObject<{ id: z.ZodString; checkpoint: z.ZodString; axes: z.ZodArray<z.ZodString>; cells: z.ZodArray<z.ZodObject<{ context: z.ZodRecord<z.ZodString, z.ZodUnknown>; status: z.ZodEnum<{ captured: 'captured'; unavailable: 'unavailable'; }>; reason: z.ZodOptional<z.ZodString>; diff: z.ZodNullable<z.ZodObject<{ status: z.ZodEnum<{ changed: 'changed'; "no-change-observed": 'no-change-observed'; "insufficient-evidence": 'insufficient-evidence'; }>; channels: z.ZodArray<z.ZodString>; differences: z.ZodNumber; limitations: z.ZodArray<z.ZodString>; }, z.core.$strict>>; observation: z.ZodOptional<z.ZodObject<{ manifest: z.ZodObject<{ captureVersion: z.ZodString; normalizationVersion: z.ZodString; specimenId: z.ZodString; capturedUtc: z.ZodString; bench: z.ZodObject<{ name: z.ZodString; version: z.ZodString; plugins: z.ZodArray<z.ZodObject<{ id: z.ZodString; version: z.ZodNullable<z.ZodString>; }, z.core.$strict>>; }, z.core.$strict>; driver: z.ZodObject<{ name: z.ZodLiteral<'host'>; emulates: z.ZodArray<z.ZodString>; }, z.core.$strict>; checkpoint: z.ZodObject<{ name: z.ZodString; actionMode: z.ZodEnum<{ play: 'play'; none: 'none'; "real-input": 'real-input'; }>; ready: z.ZodObject<{ steps: z.ZodArray<z.ZodString>; outcome: z.ZodEnum<{ ready: 'ready'; "elements-undefined": 'elements-undefined'; }>; deadlineMs: z.ZodNumber; }, z.core.$strict>; baseline: z.ZodObject<{ clock: z.ZodUnion<readonly [z.ZodLiteral<'real'>, z.ZodObject<{ pinned: z.ZodString; }, z.core.$strict>]>; random: z.ZodObject<{ source: z.ZodLiteral<'seeded'>; seed: z.ZodNumber; }, z.core.$strict>; storage: z.ZodLiteral<'empty'>; }, z.core.$strict>; }, z.core.$strict>; source: z.ZodObject<{ revision: z.ZodNullable<z.ZodString>; digest: z.ZodString; dirty: z.ZodNullable<z.ZodBoolean>; }, z.core.$strict>; dependencies: z.ZodString; browser: z.ZodObject<{ name: z.ZodString; version: z.ZodString; platform: z.ZodString; build: z.ZodNullable<z.ZodString>; }, z.core.$strict>; job: z.ZodOptional<z.ZodObject<{ name: z.ZodString; step: z.ZodNumber; description: z.ZodString; }, z.core.$strict>>; set: z.ZodOptional<z.ZodString>; context: z.ZodObject<{ viewport: z.ZodObject<{ width: z.ZodNumber; height: z.ZodNumber; }, z.core.$strict>; container: z.ZodOptional<z.ZodObject<{ width: z.ZodNumber; height: z.ZodOptional<z.ZodNumber>; }, z.core.$strict>>; theme: z.ZodEnum<{ light: 'light'; dark: 'dark'; "high-contrast": 'high-contrast'; }>; locale: z.ZodString; pointer: z.ZodOptional<z.ZodEnum<{ coarse: 'coarse'; fine: 'fine'; }>>; reducedMotion: z.ZodEnum<{ "no-preference": 'no-preference'; reduce: 'reduce'; }>; motion: z.ZodEnum<{ natural: 'natural'; settled: 'settled'; }>; themeMedia: z.ZodOptional<z.ZodLiteral<'browser-default'>>; pixelRatio: z.ZodNumber; observed: z.ZodObject<{ width: z.ZodNumber; height: z.ZodNumber; media: z.ZodBoolean; colorScheme: z.ZodEnum<{ light: 'light'; dark: 'dark'; }>; contrast: z.ZodEnum<{ more: 'more'; less: 'less'; custom: 'custom'; "no-preference": 'no-preference'; }>; reducedMotion: z.ZodEnum<{ "no-preference": 'no-preference'; reduce: 'reduce'; }>; language: z.ZodString; devicePixelRatio: z.ZodNumber; }, z.core.$strict>; resources: z.ZodObject<{ fonts: z.ZodArray<z.ZodObject<{ family: z.ZodString; weight: z.ZodString; style: z.ZodString; status: z.ZodString; }, z.core.$strict>>; remote: z.ZodArray<z.ZodObject<{ url: z.ZodString; status: z.ZodNumber; }, z.core.$strict>>; }, z.core.$strict>; }, z.core.$strict>; }, z.core.$strict>; channels: z.ZodObject<{ dom: z.ZodObject<{ raw: z.ZodString; normalized: z.ZodString; }, z.core.$strict>; a11y: z.ZodObject<{ snapshot: z.ZodString; axe: z.ZodUnion<readonly [z.ZodLiteral<'not-run'>, z.ZodObject<{ status: z.ZodEnum<{ passed: 'passed'; warning: 'warning'; failed: 'failed'; "not-run": 'not-run'; }>; policy: z.ZodEnum<{ error: 'error'; todo: 'todo'; off: 'off'; disabled: 'disabled'; manual: 'manual'; }>; reason: z.ZodOptional<z.ZodString>; violations: z.ZodArray<z.ZodObject<{ id: z.ZodString; impact: z.ZodNullable<z.ZodString>; help: z.ZodString; targets: z.ZodArray<z.ZodString>; details: z.ZodArray<z.ZodString>; }, z.core.$strict>>; incomplete: z.ZodNumber; incompleteChecks: z.ZodArray<z.ZodObject<{ id: z.ZodString; impact: z.ZodNullable<z.ZodString>; help: z.ZodString; targets: z.ZodArray<z.ZodString>; details: z.ZodArray<z.ZodString>; }, z.core.$strict>>; exceptions: z.ZodArray<z.ZodObject<{ rule: z.ZodString; target: z.ZodString; reason: z.ZodString; matched: z.ZodArray<z.ZodString>; }, z.core.$strict>>; engine: z.ZodOptional<z.ZodString>; }, z.core.$strict>]>; }, z.core.$strict>; events: z.ZodObject<{ declared: z.ZodArray<z.ZodObject<{ type: z.ZodString; target: z.ZodOptional<z.ZodString>; }, z.core.$strict>>; history: z.ZodArray<z.ZodObject<{ type: z.ZodString; target: z.ZodNullable<z.ZodString>; step: z.ZodNullable<z.ZodString>; composed: z.ZodBoolean; bubbles: z.ZodBoolean; trusted: z.ZodBoolean; detail: z.ZodUnknown; }, z.core.$strict>>; }, z.core.$strict>; evidence: z.ZodObject<{ expectations: z.ZodArray<z.ZodObject<{ id: z.ZodString; kind: z.ZodEnum<{ play: 'play'; a11y: 'a11y'; layout: 'layout'; state: 'state'; event: 'event'; form: 'form'; validity: 'validity'; focus: 'focus'; }>; target: z.ZodNullable<z.ZodString>; event: z.ZodOptional<z.ZodString>; absent: z.ZodOptional<z.ZodBoolean>; detail: z.ZodOptional<z.ZodUnknown>; }, z.core.$strict>>; claims: z.ZodArray<z.ZodObject<{ target: z.ZodString; ref: z.ZodNullable<z.ZodString>; obligation: z.ZodString; checkpoint: z.ZodString; expectations: z.ZodArray<z.ZodString>; source: z.ZodEnum<{ play: 'play'; declared: 'declared'; }>; checked: z.ZodOptional<z.ZodBoolean>; }, z.core.$strict>>; commands: z.ZodArray<z.ZodString>; formData: z.ZodArray<z.ZodString>; validity: z.ZodArray<z.ZodString>; attributesSet: z.ZodArray<z.ZodString>; state: z.ZodOptional<z.ZodArray<z.ZodDiscriminatedUnion<[z.ZodObject<{ kind: z.ZodEnum<{ person: 'person'; script: 'script'; }>; tag: z.ZodString; element: z.ZodNumber; property: z.ZodString; before: z.ZodUnknown; after: z.ZodUnknown; assigned: z.ZodOptional<z.ZodUnknown>; siblings: z.ZodOptional<z.ZodRecord<z.ZodString, z.ZodObject<{ before: z.ZodUnknown; after: z.ZodUnknown; }, z.core.$strict>>>; events: z.ZodArray<z.ZodObject<{ type: z.ZodString; detail: z.ZodUnknown; }, z.core.$strict>>; form: z.ZodOptional<z.ZodObject<{ before: z.ZodArray<z.ZodUnknown>; after: z.ZodArray<z.ZodUnknown>; }, z.core.$strict>>; }, z.core.$strict>, z.ZodObject<{ kind: z.ZodLiteral<'claim'>; tag: z.ZodString; element: z.ZodNumber; property: z.ZodString; checked: z.ZodBoolean; }, z.core.$strict>], 'kind'>>>; }, z.core.$strict>; elements: z.ZodArray<z.ZodObject<{ ref: z.ZodString; tag: z.ZodString; attributes: z.ZodRecord<z.ZodString, z.ZodString>; box: z.ZodObject<{ x: z.ZodNumber; y: z.ZodNumber; width: z.ZodNumber; height: z.ZodNumber; }, z.core.$strict>; scroll: z.ZodObject<{ width: z.ZodNumber; height: z.ZodNumber; clientWidth: z.ZodNumber; clientHeight: z.ZodNumber; }, z.core.$strict>; styles: z.ZodRecord<z.ZodString, z.ZodString>; state: z.ZodRecord<z.ZodString, z.ZodUnion<readonly [z.ZodString, z.ZodNumber, z.ZodBoolean, z.ZodNull]>>; accessibility: z.ZodOptional<z.ZodObject<{ role: z.ZodString; name: z.ZodString; states: z.ZodOptional<z.ZodObject<{ checked: z.ZodOptional<z.ZodUnion<readonly [z.ZodBoolean, z.ZodLiteral<'mixed'>]>>; pressed: z.ZodOptional<z.ZodUnion<readonly [z.ZodBoolean, z.ZodLiteral<'mixed'>]>>; selected: z.ZodOptional<z.ZodBoolean>; expanded: z.ZodOptional<z.ZodBoolean>; disabled: z.ZodOptional<z.ZodBoolean>; invalid: z.ZodOptional<z.ZodUnion<readonly [z.ZodBoolean, z.ZodLiteral<'grammar'>, z.ZodLiteral<'spelling'>]>>; readonly: z.ZodOptional<z.ZodBoolean>; required: z.ZodOptional<z.ZodBoolean>; level: z.ZodOptional<z.ZodNumber>; }, z.core.$strict>>; }, z.core.$strict>>; }, z.core.$strict>>; console: z.ZodObject<{ errors: z.ZodArray<z.ZodString>; warnings: z.ZodArray<z.ZodString>; }, z.core.$strict>; visual: z.ZodObject<{ path: z.ZodNullable<z.ZodString>; }, z.core.$strict>; }, z.core.$strict>; completeness: z.ZodObject<{ dom: z.ZodObject<{ status: z.ZodEnum<{ complete: 'complete'; partial: 'partial'; unsupported: 'unsupported'; "not-requested": 'not-requested'; }>; scope: z.ZodString; reasons: z.ZodArray<z.ZodString>; }, z.core.$strict>; a11y: z.ZodObject<{ status: z.ZodEnum<{ complete: 'complete'; partial: 'partial'; unsupported: 'unsupported'; "not-requested": 'not-requested'; }>; scope: z.ZodString; reasons: z.ZodArray<z.ZodString>; }, z.core.$strict>; layout: z.ZodObject<{ status: z.ZodEnum<{ complete: 'complete'; partial: 'partial'; unsupported: 'unsupported'; "not-requested": 'not-requested'; }>; scope: z.ZodString; reasons: z.ZodArray<z.ZodString>; }, z.core.$strict>; styles: z.ZodObject<{ status: z.ZodEnum<{ complete: 'complete'; partial: 'partial'; unsupported: 'unsupported'; "not-requested": 'not-requested'; }>; scope: z.ZodString; reasons: z.ZodArray<z.ZodString>; }, z.core.$strict>; tokens: z.ZodObject<{ status: z.ZodEnum<{ complete: 'complete'; partial: 'partial'; unsupported: 'unsupported'; "not-requested": 'not-requested'; }>; scope: z.ZodString; reasons: z.ZodArray<z.ZodString>; }, z.core.$strict>; events: z.ZodObject<{ status: z.ZodEnum<{ complete: 'complete'; partial: 'partial'; unsupported: 'unsupported'; "not-requested": 'not-requested'; }>; scope: z.ZodString; reasons: z.ZodArray<z.ZodString>; }, z.core.$strict>; visual: z.ZodObject<{ status: z.ZodEnum<{ complete: 'complete'; partial: 'partial'; unsupported: 'unsupported'; "not-requested": 'not-requested'; }>; scope: z.ZodString; reasons: z.ZodArray<z.ZodString>; }, z.core.$strict>; }, z.core.$strict>; }, z.core.$strict>>; }, z.core.$strict>>; counts: z.ZodObject<{ total: z.ZodNumber; captured: z.ZodNumber; unavailable: z.ZodNumber; changed: z.ZodNumber; unchanged: z.ZodNumber; insufficient: z.ZodNumber; }, z.core.$strict>; elapsedMs: z.ZodNumber; }, z.core.$strict>;
export const meantToFixSchema: z.ZodObject<{ job: z.ZodString; target: z.ZodString; }, z.core.$strict>;
export const migrateRequestSchema: z.ZodObject<{ files: z.ZodOptional<z.ZodArray<z.ZodString>>; apply: z.ZodOptional<z.ZodBoolean>; helpers: z.ZodOptional<z.ZodBoolean>; }, z.core.$strict>;
export const migrationReportSchema: z.ZodObject<{ mode: z.ZodEnum<{ preview: 'preview'; apply: 'apply'; }>; files: z.ZodArray<z.ZodObject<{ importPath: z.ZodString; component: z.ZodObject<{ status: z.ZodEnum<{ proposed: 'proposed'; manual: 'manual'; present: 'present'; }>; tag: z.ZodOptional<z.ZodString>; reason: z.ZodString; candidates: z.ZodArray<z.ZodString>; }, z.core.$strict>; retained: z.ZodArray<z.ZodString>; imports: z.ZodArray<z.ZodObject<{ source: z.ZodString; names: z.ZodArray<z.ZodString>; typeOnly: z.ZodBoolean; native: z.ZodOptional<z.ZodString>; reason: z.ZodString; }, z.core.$strict>>; manual: z.ZodArray<z.ZodString>; diff: z.ZodOptional<z.ZodString>; applied: z.ZodBoolean; }, z.core.$strict>>; problems: z.ZodArray<z.ZodString>; summary: z.ZodObject<{ files: z.ZodNumber; present: z.ZodNumber; proposed: z.ZodNumber; manual: z.ZodNumber; applied: z.ZodNumber; }, z.core.$strict>; }, z.core.$strict>;
export const modalitySchema: z.ZodEnum<{ pointer: 'pointer'; keyboard: 'keyboard'; "screen-reader": 'screen-reader'; "low-vision": 'low-vision'; }>;
export const noteAddRequestSchema: z.ZodObject<{ point: z.ZodOptional<z.ZodString>; pointer: z.ZodOptional<z.ZodString>; text: z.ZodString; assignee: z.ZodOptional<z.ZodString>; timeoutMs: z.ZodOptional<z.ZodNumber>; }, z.core.$strict>;
export const noteCheckRequestSchema: z.ZodObject<{ specimen: z.ZodOptional<z.ZodString>; timeoutMs: z.ZodOptional<z.ZodNumber>; }, z.core.$strict>;
export const noteCheckResultSchema: z.ZodObject<{ checked: z.ZodNumber; orphaned: z.ZodArray<z.ZodString>; weakened: z.ZodArray<z.ZodString>; unchecked: z.ZodArray<z.ZodObject<{ specimen: z.ZodString; reason: z.ZodEnum<{ "render-failed": 'render-failed'; "specimen-missing": 'specimen-missing'; }>; notes: z.ZodArray<z.ZodString>; }, z.core.$strict>>; restored: z.ZodArray<z.ZodString>; }, z.core.$strict>;
export const noteEvidenceSchema: z.ZodObject<{ revision: z.ZodOptional<z.ZodString>; capture: z.ZodOptional<z.ZodString>; }, z.core.$strict>;
export const noteHistoryEntrySchema: z.ZodObject<{ change: z.ZodEnum<{ resolved: 'resolved'; moved: 'moved'; reopened: 'reopened'; }>; reason: z.ZodString; outcome: z.ZodOptional<z.ZodEnum<{ withdrawn: 'withdrawn'; fixed: 'fixed'; declined: 'declined'; duplicate: 'duplicate'; obsolete: 'obsolete'; }>>; evidence: z.ZodOptional<z.ZodObject<{ revision: z.ZodOptional<z.ZodString>; capture: z.ZodOptional<z.ZodString>; }, z.core.$strict>>; at: z.ZodOptional<z.ZodString>; }, z.core.$strict>;
export const noteListRequestSchema: z.ZodObject<{ specimen: z.ZodOptional<z.ZodString>; state: z.ZodOptional<z.ZodEnum<{ open: 'open'; all: 'all'; resolved: 'resolved'; }>>; assignee: z.ZodOptional<z.ZodString>; orphaned: z.ZodOptional<z.ZodBoolean>; limit: z.ZodOptional<z.ZodNumber>; after: z.ZodOptional<z.ZodString>; }, z.core.$strict>;
export const noteListResultSchema: z.ZodObject<{ notes: z.ZodArray<z.ZodObject<{ id: z.ZodString; text: z.ZodString; subject: z.ZodObject<{ specimen: z.ZodString; checkpoint: z.ZodOptional<z.ZodString>; context: z.ZodRecord<z.ZodString, z.ZodString>; accessible: z.ZodObject<{ role: z.ZodOptional<z.ZodString>; name: z.ZodOptional<z.ZodString>; from: z.ZodOptional<z.ZodString>; }, z.core.$strict>; identity: z.ZodObject<{ strongest: z.ZodEnum<{ "role-name": 'role-name'; "component-position": 'component-position'; ref: 'ref'; }>; roleName: z.ZodOptional<z.ZodObject<{ role: z.ZodString; name: z.ZodString; }, z.core.$strict>>; componentPosition: z.ZodOptional<z.ZodObject<{ tag: z.ZodString; index: z.ZodNumber; }, z.core.$strict>>; ref: z.ZodString; }, z.core.$strict>; }, z.core.$strict>; pin: z.ZodObject<{ x: z.ZodNumber; y: z.ZodNumber; }, z.core.$strict>; state: z.ZodEnum<{ open: 'open'; resolved: 'resolved'; }>; orphaned: z.ZodBoolean; assignee: z.ZodOptional<z.ZodString>; resolution: z.ZodOptional<z.ZodObject<{ outcome: z.ZodEnum<{ withdrawn: 'withdrawn'; fixed: 'fixed'; declined: 'declined'; duplicate: 'duplicate'; obsolete: 'obsolete'; }>; reason: z.ZodString; evidence: z.ZodOptional<z.ZodObject<{ revision: z.ZodOptional<z.ZodString>; capture: z.ZodOptional<z.ZodString>; }, z.core.$strict>>; }, z.core.$strict>>; history: z.ZodArray<z.ZodObject<{ change: z.ZodEnum<{ resolved: 'resolved'; moved: 'moved'; reopened: 'reopened'; }>; reason: z.ZodString; outcome: z.ZodOptional<z.ZodEnum<{ withdrawn: 'withdrawn'; fixed: 'fixed'; declined: 'declined'; duplicate: 'duplicate'; obsolete: 'obsolete'; }>>; evidence: z.ZodOptional<z.ZodObject<{ revision: z.ZodOptional<z.ZodString>; capture: z.ZodOptional<z.ZodString>; }, z.core.$strict>>; at: z.ZodOptional<z.ZodString>; }, z.core.$strict>>; }, z.core.$strict>>; next: z.ZodOptional<z.ZodString>; }, z.core.$strict>;
export const noteListStateSchema: z.ZodEnum<{ open: 'open'; all: 'all'; resolved: 'resolved'; }>;
export const noteMoveRequestSchema: z.ZodObject<{ id: z.ZodString; point: z.ZodOptional<z.ZodString>; pointer: z.ZodOptional<z.ZodString>; reason: z.ZodOptional<z.ZodString>; timeoutMs: z.ZodOptional<z.ZodNumber>; }, z.core.$strict>;
export const noteOutcomeSchema: z.ZodEnum<{ withdrawn: 'withdrawn'; fixed: 'fixed'; declined: 'declined'; duplicate: 'duplicate'; obsolete: 'obsolete'; }>;
export const noteReopenRequestSchema: z.ZodObject<{ id: z.ZodString; reason: z.ZodOptional<z.ZodString>; }, z.core.$strict>;
export const noteResolutionSchema: z.ZodObject<{ outcome: z.ZodEnum<{ withdrawn: 'withdrawn'; fixed: 'fixed'; declined: 'declined'; duplicate: 'duplicate'; obsolete: 'obsolete'; }>; reason: z.ZodString; evidence: z.ZodOptional<z.ZodObject<{ revision: z.ZodOptional<z.ZodString>; capture: z.ZodOptional<z.ZodString>; }, z.core.$strict>>; }, z.core.$strict>;
export const noteResolveRequestSchema: z.ZodObject<{ id: z.ZodOptional<z.ZodString>; ids: z.ZodOptional<z.ZodArray<z.ZodString>>; outcome: z.ZodEnum<{ withdrawn: 'withdrawn'; fixed: 'fixed'; declined: 'declined'; duplicate: 'duplicate'; obsolete: 'obsolete'; }>; reason: z.ZodOptional<z.ZodString>; evidence: z.ZodOptional<z.ZodObject<{ revision: z.ZodOptional<z.ZodString>; capture: z.ZodOptional<z.ZodString>; }, z.core.$strict>>; }, z.core.$strict>;
export const noteResolveResultSchema: z.ZodObject<{ resolved: z.ZodArray<z.ZodObject<{ id: z.ZodString; text: z.ZodString; subject: z.ZodObject<{ specimen: z.ZodString; checkpoint: z.ZodOptional<z.ZodString>; context: z.ZodRecord<z.ZodString, z.ZodString>; accessible: z.ZodObject<{ role: z.ZodOptional<z.ZodString>; name: z.ZodOptional<z.ZodString>; from: z.ZodOptional<z.ZodString>; }, z.core.$strict>; identity: z.ZodObject<{ strongest: z.ZodEnum<{ "role-name": 'role-name'; "component-position": 'component-position'; ref: 'ref'; }>; roleName: z.ZodOptional<z.ZodObject<{ role: z.ZodString; name: z.ZodString; }, z.core.$strict>>; componentPosition: z.ZodOptional<z.ZodObject<{ tag: z.ZodString; index: z.ZodNumber; }, z.core.$strict>>; ref: z.ZodString; }, z.core.$strict>; }, z.core.$strict>; pin: z.ZodObject<{ x: z.ZodNumber; y: z.ZodNumber; }, z.core.$strict>; state: z.ZodEnum<{ open: 'open'; resolved: 'resolved'; }>; orphaned: z.ZodBoolean; assignee: z.ZodOptional<z.ZodString>; resolution: z.ZodOptional<z.ZodObject<{ outcome: z.ZodEnum<{ withdrawn: 'withdrawn'; fixed: 'fixed'; declined: 'declined'; duplicate: 'duplicate'; obsolete: 'obsolete'; }>; reason: z.ZodString; evidence: z.ZodOptional<z.ZodObject<{ revision: z.ZodOptional<z.ZodString>; capture: z.ZodOptional<z.ZodString>; }, z.core.$strict>>; }, z.core.$strict>>; history: z.ZodArray<z.ZodObject<{ change: z.ZodEnum<{ resolved: 'resolved'; moved: 'moved'; reopened: 'reopened'; }>; reason: z.ZodString; outcome: z.ZodOptional<z.ZodEnum<{ withdrawn: 'withdrawn'; fixed: 'fixed'; declined: 'declined'; duplicate: 'duplicate'; obsolete: 'obsolete'; }>>; evidence: z.ZodOptional<z.ZodObject<{ revision: z.ZodOptional<z.ZodString>; capture: z.ZodOptional<z.ZodString>; }, z.core.$strict>>; at: z.ZodOptional<z.ZodString>; }, z.core.$strict>>; }, z.core.$strict>>; skipped: z.ZodArray<z.ZodObject<{ id: z.ZodString; code: z.ZodEnum<{ NOTE_ALREADY_RESOLVED: 'NOTE_ALREADY_RESOLVED'; NOTE_NOT_FOUND: 'NOTE_NOT_FOUND'; }>; reason: z.ZodString; }, z.core.$strict>>; }, z.core.$strict>;
export const noteResultSchema: z.ZodObject<{ note: z.ZodObject<{ id: z.ZodString; text: z.ZodString; subject: z.ZodObject<{ specimen: z.ZodString; checkpoint: z.ZodOptional<z.ZodString>; context: z.ZodRecord<z.ZodString, z.ZodString>; accessible: z.ZodObject<{ role: z.ZodOptional<z.ZodString>; name: z.ZodOptional<z.ZodString>; from: z.ZodOptional<z.ZodString>; }, z.core.$strict>; identity: z.ZodObject<{ strongest: z.ZodEnum<{ "role-name": 'role-name'; "component-position": 'component-position'; ref: 'ref'; }>; roleName: z.ZodOptional<z.ZodObject<{ role: z.ZodString; name: z.ZodString; }, z.core.$strict>>; componentPosition: z.ZodOptional<z.ZodObject<{ tag: z.ZodString; index: z.ZodNumber; }, z.core.$strict>>; ref: z.ZodString; }, z.core.$strict>; }, z.core.$strict>; pin: z.ZodObject<{ x: z.ZodNumber; y: z.ZodNumber; }, z.core.$strict>; state: z.ZodEnum<{ open: 'open'; resolved: 'resolved'; }>; orphaned: z.ZodBoolean; assignee: z.ZodOptional<z.ZodString>; resolution: z.ZodOptional<z.ZodObject<{ outcome: z.ZodEnum<{ withdrawn: 'withdrawn'; fixed: 'fixed'; declined: 'declined'; duplicate: 'duplicate'; obsolete: 'obsolete'; }>; reason: z.ZodString; evidence: z.ZodOptional<z.ZodObject<{ revision: z.ZodOptional<z.ZodString>; capture: z.ZodOptional<z.ZodString>; }, z.core.$strict>>; }, z.core.$strict>>; history: z.ZodArray<z.ZodObject<{ change: z.ZodEnum<{ resolved: 'resolved'; moved: 'moved'; reopened: 'reopened'; }>; reason: z.ZodString; outcome: z.ZodOptional<z.ZodEnum<{ withdrawn: 'withdrawn'; fixed: 'fixed'; declined: 'declined'; duplicate: 'duplicate'; obsolete: 'obsolete'; }>>; evidence: z.ZodOptional<z.ZodObject<{ revision: z.ZodOptional<z.ZodString>; capture: z.ZodOptional<z.ZodString>; }, z.core.$strict>>; at: z.ZodOptional<z.ZodString>; }, z.core.$strict>>; }, z.core.$strict>; }, z.core.$strict>;
export const noteSchema: z.ZodObject<{ id: z.ZodString; text: z.ZodString; subject: z.ZodObject<{ specimen: z.ZodString; checkpoint: z.ZodOptional<z.ZodString>; context: z.ZodRecord<z.ZodString, z.ZodString>; accessible: z.ZodObject<{ role: z.ZodOptional<z.ZodString>; name: z.ZodOptional<z.ZodString>; from: z.ZodOptional<z.ZodString>; }, z.core.$strict>; identity: z.ZodObject<{ strongest: z.ZodEnum<{ "role-name": 'role-name'; "component-position": 'component-position'; ref: 'ref'; }>; roleName: z.ZodOptional<z.ZodObject<{ role: z.ZodString; name: z.ZodString; }, z.core.$strict>>; componentPosition: z.ZodOptional<z.ZodObject<{ tag: z.ZodString; index: z.ZodNumber; }, z.core.$strict>>; ref: z.ZodString; }, z.core.$strict>; }, z.core.$strict>; pin: z.ZodObject<{ x: z.ZodNumber; y: z.ZodNumber; }, z.core.$strict>; state: z.ZodEnum<{ open: 'open'; resolved: 'resolved'; }>; orphaned: z.ZodBoolean; assignee: z.ZodOptional<z.ZodString>; resolution: z.ZodOptional<z.ZodObject<{ outcome: z.ZodEnum<{ withdrawn: 'withdrawn'; fixed: 'fixed'; declined: 'declined'; duplicate: 'duplicate'; obsolete: 'obsolete'; }>; reason: z.ZodString; evidence: z.ZodOptional<z.ZodObject<{ revision: z.ZodOptional<z.ZodString>; capture: z.ZodOptional<z.ZodString>; }, z.core.$strict>>; }, z.core.$strict>>; history: z.ZodArray<z.ZodObject<{ change: z.ZodEnum<{ resolved: 'resolved'; moved: 'moved'; reopened: 'reopened'; }>; reason: z.ZodString; outcome: z.ZodOptional<z.ZodEnum<{ withdrawn: 'withdrawn'; fixed: 'fixed'; declined: 'declined'; duplicate: 'duplicate'; obsolete: 'obsolete'; }>>; evidence: z.ZodOptional<z.ZodObject<{ revision: z.ZodOptional<z.ZodString>; capture: z.ZodOptional<z.ZodString>; }, z.core.$strict>>; at: z.ZodOptional<z.ZodString>; }, z.core.$strict>>; }, z.core.$strict>;
export const noteStateSchema: z.ZodEnum<{ open: 'open'; resolved: 'resolved'; }>;
export const noteSubjectSchema: z.ZodObject<{ specimen: z.ZodString; checkpoint: z.ZodOptional<z.ZodString>; context: z.ZodRecord<z.ZodString, z.ZodString>; accessible: z.ZodObject<{ role: z.ZodOptional<z.ZodString>; name: z.ZodOptional<z.ZodString>; from: z.ZodOptional<z.ZodString>; }, z.core.$strict>; identity: z.ZodObject<{ strongest: z.ZodEnum<{ "role-name": 'role-name'; "component-position": 'component-position'; ref: 'ref'; }>; roleName: z.ZodOptional<z.ZodObject<{ role: z.ZodString; name: z.ZodString; }, z.core.$strict>>; componentPosition: z.ZodOptional<z.ZodObject<{ tag: z.ZodString; index: z.ZodNumber; }, z.core.$strict>>; ref: z.ZodString; }, z.core.$strict>; }, z.core.$strict>;
export const observationSchema: z.ZodObject<{ manifest: z.ZodObject<{ captureVersion: z.ZodString; normalizationVersion: z.ZodString; specimenId: z.ZodString; capturedUtc: z.ZodString; bench: z.ZodObject<{ name: z.ZodString; version: z.ZodString; plugins: z.ZodArray<z.ZodObject<{ id: z.ZodString; version: z.ZodNullable<z.ZodString>; }, z.core.$strict>>; }, z.core.$strict>; driver: z.ZodObject<{ name: z.ZodLiteral<'host'>; emulates: z.ZodArray<z.ZodString>; }, z.core.$strict>; checkpoint: z.ZodObject<{ name: z.ZodString; actionMode: z.ZodEnum<{ play: 'play'; none: 'none'; "real-input": 'real-input'; }>; ready: z.ZodObject<{ steps: z.ZodArray<z.ZodString>; outcome: z.ZodEnum<{ ready: 'ready'; "elements-undefined": 'elements-undefined'; }>; deadlineMs: z.ZodNumber; }, z.core.$strict>; baseline: z.ZodObject<{ clock: z.ZodUnion<readonly [z.ZodLiteral<'real'>, z.ZodObject<{ pinned: z.ZodString; }, z.core.$strict>]>; random: z.ZodObject<{ source: z.ZodLiteral<'seeded'>; seed: z.ZodNumber; }, z.core.$strict>; storage: z.ZodLiteral<'empty'>; }, z.core.$strict>; }, z.core.$strict>; source: z.ZodObject<{ revision: z.ZodNullable<z.ZodString>; digest: z.ZodString; dirty: z.ZodNullable<z.ZodBoolean>; }, z.core.$strict>; dependencies: z.ZodString; browser: z.ZodObject<{ name: z.ZodString; version: z.ZodString; platform: z.ZodString; build: z.ZodNullable<z.ZodString>; }, z.core.$strict>; job: z.ZodOptional<z.ZodObject<{ name: z.ZodString; step: z.ZodNumber; description: z.ZodString; }, z.core.$strict>>; set: z.ZodOptional<z.ZodString>; context: z.ZodObject<{ viewport: z.ZodObject<{ width: z.ZodNumber; height: z.ZodNumber; }, z.core.$strict>; container: z.ZodOptional<z.ZodObject<{ width: z.ZodNumber; height: z.ZodOptional<z.ZodNumber>; }, z.core.$strict>>; theme: z.ZodEnum<{ light: 'light'; dark: 'dark'; "high-contrast": 'high-contrast'; }>; locale: z.ZodString; pointer: z.ZodOptional<z.ZodEnum<{ coarse: 'coarse'; fine: 'fine'; }>>; reducedMotion: z.ZodEnum<{ "no-preference": 'no-preference'; reduce: 'reduce'; }>; motion: z.ZodEnum<{ natural: 'natural'; settled: 'settled'; }>; themeMedia: z.ZodOptional<z.ZodLiteral<'browser-default'>>; pixelRatio: z.ZodNumber; observed: z.ZodObject<{ width: z.ZodNumber; height: z.ZodNumber; media: z.ZodBoolean; colorScheme: z.ZodEnum<{ light: 'light'; dark: 'dark'; }>; contrast: z.ZodEnum<{ more: 'more'; less: 'less'; custom: 'custom'; "no-preference": 'no-preference'; }>; reducedMotion: z.ZodEnum<{ "no-preference": 'no-preference'; reduce: 'reduce'; }>; language: z.ZodString; devicePixelRatio: z.ZodNumber; }, z.core.$strict>; resources: z.ZodObject<{ fonts: z.ZodArray<z.ZodObject<{ family: z.ZodString; weight: z.ZodString; style: z.ZodString; status: z.ZodString; }, z.core.$strict>>; remote: z.ZodArray<z.ZodObject<{ url: z.ZodString; status: z.ZodNumber; }, z.core.$strict>>; }, z.core.$strict>; }, z.core.$strict>; }, z.core.$strict>; channels: z.ZodObject<{ dom: z.ZodObject<{ raw: z.ZodString; normalized: z.ZodString; }, z.core.$strict>; a11y: z.ZodObject<{ snapshot: z.ZodString; axe: z.ZodUnion<readonly [z.ZodLiteral<'not-run'>, z.ZodObject<{ status: z.ZodEnum<{ passed: 'passed'; warning: 'warning'; failed: 'failed'; "not-run": 'not-run'; }>; policy: z.ZodEnum<{ error: 'error'; todo: 'todo'; off: 'off'; disabled: 'disabled'; manual: 'manual'; }>; reason: z.ZodOptional<z.ZodString>; violations: z.ZodArray<z.ZodObject<{ id: z.ZodString; impact: z.ZodNullable<z.ZodString>; help: z.ZodString; targets: z.ZodArray<z.ZodString>; details: z.ZodArray<z.ZodString>; }, z.core.$strict>>; incomplete: z.ZodNumber; incompleteChecks: z.ZodArray<z.ZodObject<{ id: z.ZodString; impact: z.ZodNullable<z.ZodString>; help: z.ZodString; targets: z.ZodArray<z.ZodString>; details: z.ZodArray<z.ZodString>; }, z.core.$strict>>; exceptions: z.ZodArray<z.ZodObject<{ rule: z.ZodString; target: z.ZodString; reason: z.ZodString; matched: z.ZodArray<z.ZodString>; }, z.core.$strict>>; engine: z.ZodOptional<z.ZodString>; }, z.core.$strict>]>; }, z.core.$strict>; events: z.ZodObject<{ declared: z.ZodArray<z.ZodObject<{ type: z.ZodString; target: z.ZodOptional<z.ZodString>; }, z.core.$strict>>; history: z.ZodArray<z.ZodObject<{ type: z.ZodString; target: z.ZodNullable<z.ZodString>; step: z.ZodNullable<z.ZodString>; composed: z.ZodBoolean; bubbles: z.ZodBoolean; trusted: z.ZodBoolean; detail: z.ZodUnknown; }, z.core.$strict>>; }, z.core.$strict>; evidence: z.ZodObject<{ expectations: z.ZodArray<z.ZodObject<{ id: z.ZodString; kind: z.ZodEnum<{ play: 'play'; a11y: 'a11y'; layout: 'layout'; state: 'state'; event: 'event'; form: 'form'; validity: 'validity'; focus: 'focus'; }>; target: z.ZodNullable<z.ZodString>; event: z.ZodOptional<z.ZodString>; absent: z.ZodOptional<z.ZodBoolean>; detail: z.ZodOptional<z.ZodUnknown>; }, z.core.$strict>>; claims: z.ZodArray<z.ZodObject<{ target: z.ZodString; ref: z.ZodNullable<z.ZodString>; obligation: z.ZodString; checkpoint: z.ZodString; expectations: z.ZodArray<z.ZodString>; source: z.ZodEnum<{ play: 'play'; declared: 'declared'; }>; checked: z.ZodOptional<z.ZodBoolean>; }, z.core.$strict>>; commands: z.ZodArray<z.ZodString>; formData: z.ZodArray<z.ZodString>; validity: z.ZodArray<z.ZodString>; attributesSet: z.ZodArray<z.ZodString>; state: z.ZodOptional<z.ZodArray<z.ZodDiscriminatedUnion<[z.ZodObject<{ kind: z.ZodEnum<{ person: 'person'; script: 'script'; }>; tag: z.ZodString; element: z.ZodNumber; property: z.ZodString; before: z.ZodUnknown; after: z.ZodUnknown; assigned: z.ZodOptional<z.ZodUnknown>; siblings: z.ZodOptional<z.ZodRecord<z.ZodString, z.ZodObject<{ before: z.ZodUnknown; after: z.ZodUnknown; }, z.core.$strict>>>; events: z.ZodArray<z.ZodObject<{ type: z.ZodString; detail: z.ZodUnknown; }, z.core.$strict>>; form: z.ZodOptional<z.ZodObject<{ before: z.ZodArray<z.ZodUnknown>; after: z.ZodArray<z.ZodUnknown>; }, z.core.$strict>>; }, z.core.$strict>, z.ZodObject<{ kind: z.ZodLiteral<'claim'>; tag: z.ZodString; element: z.ZodNumber; property: z.ZodString; checked: z.ZodBoolean; }, z.core.$strict>], 'kind'>>>; }, z.core.$strict>; elements: z.ZodArray<z.ZodObject<{ ref: z.ZodString; tag: z.ZodString; attributes: z.ZodRecord<z.ZodString, z.ZodString>; box: z.ZodObject<{ x: z.ZodNumber; y: z.ZodNumber; width: z.ZodNumber; height: z.ZodNumber; }, z.core.$strict>; scroll: z.ZodObject<{ width: z.ZodNumber; height: z.ZodNumber; clientWidth: z.ZodNumber; clientHeight: z.ZodNumber; }, z.core.$strict>; styles: z.ZodRecord<z.ZodString, z.ZodString>; state: z.ZodRecord<z.ZodString, z.ZodUnion<readonly [z.ZodString, z.ZodNumber, z.ZodBoolean, z.ZodNull]>>; accessibility: z.ZodOptional<z.ZodObject<{ role: z.ZodString; name: z.ZodString; states: z.ZodOptional<z.ZodObject<{ checked: z.ZodOptional<z.ZodUnion<readonly [z.ZodBoolean, z.ZodLiteral<'mixed'>]>>; pressed: z.ZodOptional<z.ZodUnion<readonly [z.ZodBoolean, z.ZodLiteral<'mixed'>]>>; selected: z.ZodOptional<z.ZodBoolean>; expanded: z.ZodOptional<z.ZodBoolean>; disabled: z.ZodOptional<z.ZodBoolean>; invalid: z.ZodOptional<z.ZodUnion<readonly [z.ZodBoolean, z.ZodLiteral<'grammar'>, z.ZodLiteral<'spelling'>]>>; readonly: z.ZodOptional<z.ZodBoolean>; required: z.ZodOptional<z.ZodBoolean>; level: z.ZodOptional<z.ZodNumber>; }, z.core.$strict>>; }, z.core.$strict>>; }, z.core.$strict>>; console: z.ZodObject<{ errors: z.ZodArray<z.ZodString>; warnings: z.ZodArray<z.ZodString>; }, z.core.$strict>; visual: z.ZodObject<{ path: z.ZodNullable<z.ZodString>; }, z.core.$strict>; }, z.core.$strict>; completeness: z.ZodObject<{ dom: z.ZodObject<{ status: z.ZodEnum<{ complete: 'complete'; partial: 'partial'; unsupported: 'unsupported'; "not-requested": 'not-requested'; }>; scope: z.ZodString; reasons: z.ZodArray<z.ZodString>; }, z.core.$strict>; a11y: z.ZodObject<{ status: z.ZodEnum<{ complete: 'complete'; partial: 'partial'; unsupported: 'unsupported'; "not-requested": 'not-requested'; }>; scope: z.ZodString; reasons: z.ZodArray<z.ZodString>; }, z.core.$strict>; layout: z.ZodObject<{ status: z.ZodEnum<{ complete: 'complete'; partial: 'partial'; unsupported: 'unsupported'; "not-requested": 'not-requested'; }>; scope: z.ZodString; reasons: z.ZodArray<z.ZodString>; }, z.core.$strict>; styles: z.ZodObject<{ status: z.ZodEnum<{ complete: 'complete'; partial: 'partial'; unsupported: 'unsupported'; "not-requested": 'not-requested'; }>; scope: z.ZodString; reasons: z.ZodArray<z.ZodString>; }, z.core.$strict>; tokens: z.ZodObject<{ status: z.ZodEnum<{ complete: 'complete'; partial: 'partial'; unsupported: 'unsupported'; "not-requested": 'not-requested'; }>; scope: z.ZodString; reasons: z.ZodArray<z.ZodString>; }, z.core.$strict>; events: z.ZodObject<{ status: z.ZodEnum<{ complete: 'complete'; partial: 'partial'; unsupported: 'unsupported'; "not-requested": 'not-requested'; }>; scope: z.ZodString; reasons: z.ZodArray<z.ZodString>; }, z.core.$strict>; visual: z.ZodObject<{ status: z.ZodEnum<{ complete: 'complete'; partial: 'partial'; unsupported: 'unsupported'; "not-requested": 'not-requested'; }>; scope: z.ZodString; reasons: z.ZodArray<z.ZodString>; }, z.core.$strict>; }, z.core.$strict>; }, z.core.$strict>;
export const packCheckRequestSchema: z.ZodObject<{ component: z.ZodOptional<z.ZodString>; timeoutMs: z.ZodOptional<z.ZodNumber>; workers: z.ZodOptional<z.ZodNumber>; allowFailed: z.ZodOptional<z.ZodArray<z.ZodString>>; reusePass: z.ZodOptional<z.ZodBoolean>; fingerprintsOnly: z.ZodOptional<z.ZodBoolean>; }, z.core.$strict>;
export const packCheckRunSchema: z.ZodObject<{ valid: z.ZodBoolean; changed: z.ZodArray<z.ZodString>; added: z.ZodArray<z.ZodString>; removed: z.ZodArray<z.ZodString>; library: z.ZodString; directory: z.ZodString; problems: z.ZodArray<z.ZodObject<{ code: z.ZodString; path: z.ZodString; at: z.ZodOptional<z.ZodString>; message: z.ZodString; }, z.core.$strict>>; components: z.ZodArray<z.ZodObject<{ tag: z.ZodString; gaps: z.ZodArray<z.ZodObject<{ kind: z.ZodString; section: z.ZodOptional<z.ZodString>; name: z.ZodOptional<z.ZodString>; }, z.core.$strict>>; }, z.core.$strict>>; omitted: z.ZodArray<z.ZodObject<{ tag: z.ZodString; field: z.ZodString; reason: z.ZodString; }, z.core.$strict>>; guides: z.ZodObject<{ verified: z.ZodNumber; authored: z.ZodNumber; invalidClaims: z.ZodArray<z.ZodObject<{ specimen: z.ZodString; target: z.ZodString; obligation: z.ZodString; reason: z.ZodString; }, z.core.$strict>>; claimed: z.ZodNumber; }, z.core.$strict>; examples: z.ZodObject<{ kept: z.ZodNumber; leftOut: z.ZodArray<z.ZodObject<{ tag: z.ZodString; from: z.ZodString; reason: z.ZodString; }, z.core.$strict>>; }, z.core.$strict>; selection: z.ZodObject<{ component: z.ZodNullable<z.ZodString>; complete: z.ZodBoolean; reason: z.ZodString; }, z.core.$strict>; firstPass: z.ZodOptional<z.ZodObject<{ reused: z.ZodBoolean; reason: z.ZodString; }, z.core.$strict>>; cases: z.ZodObject<{ total: z.ZodNumber; passed: z.ZodNumber; failed: z.ZodArray<z.ZodObject<{ id: z.ZodString; message: z.ZodString; }, z.core.$strict>>; retried: z.ZodArray<z.ZodString>; unstable: z.ZodArray<z.ZodString>; skipped: z.ZodNumber; }, z.core.$strict>; elapsedMs: z.ZodNumber; }, z.core.$strict>;
export const packExportRequestSchema: z.ZodObject<{ directory: z.ZodString; revision: z.ZodOptional<z.ZodString>; }, z.core.$strict>;
export const packExportRunSchema: z.ZodObject<{ library: z.ZodString; directory: z.ZodString; digest: z.ZodString; files: z.ZodArray<z.ZodString>; keptPackToml: z.ZodBoolean; }, z.core.$strict>;
export const packFingerprintCheckRunSchema: z.ZodObject<{ valid: z.ZodBoolean; stale: z.ZodArray<z.ZodObject<{ file: z.ZodString; pattern: z.ZodString; name: z.ZodString; reason: z.ZodLiteral<'fingerprint'>; tags: z.ZodArray<z.ZodString>; origin: z.ZodObject<{ id: z.ZodString; checkpoint: z.ZodOptional<z.ZodString>; context: z.ZodOptional<z.ZodObject<{ viewport: z.ZodOptional<z.ZodObject<{ width: z.ZodNumber; height: z.ZodNumber; }, z.core.$strict>>; container: z.ZodOptional<z.ZodOptional<z.ZodObject<{ width: z.ZodNumber; height: z.ZodOptional<z.ZodNumber>; }, z.core.$strict>>>; theme: z.ZodOptional<z.ZodEnum<{ light: 'light'; dark: 'dark'; "high-contrast": 'high-contrast'; }>>; pointer: z.ZodOptional<z.ZodOptional<z.ZodEnum<{ coarse: 'coarse'; fine: 'fine'; }>>>; reducedMotion: z.ZodOptional<z.ZodEnum<{ "no-preference": 'no-preference'; reduce: 'reduce'; }>>; motion: z.ZodOptional<z.ZodEnum<{ natural: 'natural'; settled: 'settled'; }>>; themeMedia: z.ZodOptional<z.ZodOptional<z.ZodLiteral<'browser-default'>>>; locale: z.ZodOptional<z.ZodString>; }, z.core.$strict>>; target: z.ZodOptional<z.ZodObject<{ role: z.ZodUnion<readonly [z.ZodString, z.ZodArray<z.ZodString>]>; name: z.ZodOptional<z.ZodString>; nameStartsWith: z.ZodOptional<z.ZodString>; nameContains: z.ZodOptional<z.ZodString>; }, z.core.$strict>>; }, z.core.$strict>; }, z.core.$strict>>; changedTags: z.ZodArray<z.ZodString>; elapsedMs: z.ZodNumber; }, z.core.$strict>;
export const packRequestSchema: z.ZodObject<{ component: z.ZodOptional<z.ZodString>; timeoutMs: z.ZodOptional<z.ZodNumber>; workers: z.ZodOptional<z.ZodNumber>; allowFailed: z.ZodOptional<z.ZodArray<z.ZodString>>; reusePass: z.ZodOptional<z.ZodBoolean>; }, z.core.$strict>;
export const packRunSchema: z.ZodObject<{ written: z.ZodArray<z.ZodString>; removed: z.ZodArray<z.ZodString>; library: z.ZodString; directory: z.ZodString; problems: z.ZodArray<z.ZodObject<{ code: z.ZodString; path: z.ZodString; at: z.ZodOptional<z.ZodString>; message: z.ZodString; }, z.core.$strict>>; components: z.ZodArray<z.ZodObject<{ tag: z.ZodString; gaps: z.ZodArray<z.ZodObject<{ kind: z.ZodString; section: z.ZodOptional<z.ZodString>; name: z.ZodOptional<z.ZodString>; }, z.core.$strict>>; }, z.core.$strict>>; omitted: z.ZodArray<z.ZodObject<{ tag: z.ZodString; field: z.ZodString; reason: z.ZodString; }, z.core.$strict>>; guides: z.ZodObject<{ verified: z.ZodNumber; authored: z.ZodNumber; invalidClaims: z.ZodArray<z.ZodObject<{ specimen: z.ZodString; target: z.ZodString; obligation: z.ZodString; reason: z.ZodString; }, z.core.$strict>>; claimed: z.ZodNumber; }, z.core.$strict>; examples: z.ZodObject<{ kept: z.ZodNumber; leftOut: z.ZodArray<z.ZodObject<{ tag: z.ZodString; from: z.ZodString; reason: z.ZodString; }, z.core.$strict>>; }, z.core.$strict>; selection: z.ZodObject<{ component: z.ZodNullable<z.ZodString>; complete: z.ZodBoolean; reason: z.ZodString; }, z.core.$strict>; firstPass: z.ZodOptional<z.ZodObject<{ reused: z.ZodBoolean; reason: z.ZodString; }, z.core.$strict>>; cases: z.ZodObject<{ total: z.ZodNumber; passed: z.ZodNumber; failed: z.ZodArray<z.ZodObject<{ id: z.ZodString; message: z.ZodString; }, z.core.$strict>>; retried: z.ZodArray<z.ZodString>; unstable: z.ZodArray<z.ZodString>; skipped: z.ZodNumber; }, z.core.$strict>; elapsedMs: z.ZodNumber; }, z.core.$strict>;
export const pageCheckRequestSchema: z.ZodObject<{ file: z.ZodString; context: z.ZodOptional<z.ZodObject<{ viewport: z.ZodOptional<z.ZodObject<{ width: z.ZodNumber; height: z.ZodNumber; }, z.core.$strict>>; container: z.ZodOptional<z.ZodOptional<z.ZodObject<{ width: z.ZodNumber; height: z.ZodOptional<z.ZodNumber>; }, z.core.$strict>>>; theme: z.ZodOptional<z.ZodEnum<{ light: 'light'; dark: 'dark'; "high-contrast": 'high-contrast'; }>>; pointer: z.ZodOptional<z.ZodOptional<z.ZodEnum<{ coarse: 'coarse'; fine: 'fine'; }>>>; reducedMotion: z.ZodOptional<z.ZodEnum<{ "no-preference": 'no-preference'; reduce: 'reduce'; }>>; motion: z.ZodOptional<z.ZodEnum<{ natural: 'natural'; settled: 'settled'; }>>; themeMedia: z.ZodOptional<z.ZodOptional<z.ZodLiteral<'browser-default'>>>; locale: z.ZodOptional<z.ZodString>; }, z.core.$strict>>; timeoutMs: z.ZodOptional<z.ZodNumber>; }, z.core.$strict>;
export const pageCheckResultSchema: z.ZodObject<{ file: z.ZodString; valid: z.ZodBoolean; errors: z.ZodArray<z.ZodObject<{ kind: z.ZodEnum<{ render: 'render'; play: 'play'; file: 'file'; page: 'page'; console: 'console'; accessibility: 'accessibility'; }>; message: z.ZodString; suggestion: z.ZodOptional<z.ZodString>; }, z.core.$strict>>; stories: z.ZodArray<z.ZodObject<{ story: z.ZodString; id: z.ZodString; valid: z.ZodBoolean; errors: z.ZodArray<z.ZodObject<{ kind: z.ZodEnum<{ render: 'render'; play: 'play'; file: 'file'; page: 'page'; console: 'console'; accessibility: 'accessibility'; }>; message: z.ZodString; suggestion: z.ZodOptional<z.ZodString>; }, z.core.$strict>>; moreErrors: z.ZodOptional<z.ZodNumber>; undefinedElements: z.ZodArray<z.ZodString>; notChecked: z.ZodArray<z.ZodString>; accessibility: z.ZodObject<{ checked: z.ZodBoolean; reason: z.ZodOptional<z.ZodString>; violations: z.ZodArray<z.ZodObject<{ rule: z.ZodString; impact: z.ZodNullable<z.ZodString>; help: z.ZodString; targets: z.ZodArray<z.ZodString>; more: z.ZodOptional<z.ZodNumber>; detail: z.ZodOptional<z.ZodString>; }, z.core.$strict>>; undecided: z.ZodArray<z.ZodObject<{ rule: z.ZodString; impact: z.ZodNullable<z.ZodString>; help: z.ZodString; targets: z.ZodArray<z.ZodString>; more: z.ZodOptional<z.ZodNumber>; detail: z.ZodOptional<z.ZodString>; }, z.core.$strict>>; }, z.core.$strict>; screenshot: z.ZodNullable<z.ZodString>; }, z.core.$strict>>; }, z.core.$strict>;
export const panelCalibrateEvidenceSchema: z.ZodObject<{ visual: z.ZodOptional<z.ZodString>; walk: z.ZodOptional<z.ZodString>; }, z.core.$strict>;
export const panelCalibrateItemSchema: z.ZodObject<{ item: z.ZodString; summary: z.ZodString; evidence: z.ZodObject<{ visual: z.ZodOptional<z.ZodString>; walk: z.ZodOptional<z.ZodString>; }, z.core.$strict>; panelVerdict: z.ZodOptional<z.ZodEnum<{ accept: 'accept'; reject: 'reject'; }>>; }, z.core.$strict>;
export const panelCalibrateJudgementSchema: z.ZodObject<{ item: z.ZodString; verdict: z.ZodEnum<{ accept: 'accept'; reject: 'reject'; }>; reason: z.ZodOptional<z.ZodString>; }, z.core.$strict>;
export const panelCalibrateRecordRequestSchema: z.ZodObject<{ action: z.ZodLiteral<'record'>; sample: z.ZodString; judgements: z.ZodArray<z.ZodObject<{ item: z.ZodString; verdict: z.ZodEnum<{ accept: 'accept'; reject: 'reject'; }>; reason: z.ZodOptional<z.ZodString>; }, z.core.$strict>>; }, z.core.$strict>;
export const panelCalibrateRequestSchema: z.ZodUnion<readonly [z.ZodObject<{ action: z.ZodLiteral<'sample'>; count: z.ZodOptional<z.ZodNumber>; seed: z.ZodOptional<z.ZodNumber>; }, z.core.$strict>, z.ZodObject<{ action: z.ZodLiteral<'record'>; sample: z.ZodString; judgements: z.ZodArray<z.ZodObject<{ item: z.ZodString; verdict: z.ZodEnum<{ accept: 'accept'; reject: 'reject'; }>; reason: z.ZodOptional<z.ZodString>; }, z.core.$strict>>; }, z.core.$strict>]>;
export const panelCalibrateResultSchema: z.ZodObject<{ sample: z.ZodString; items: z.ZodArray<z.ZodObject<{ item: z.ZodString; summary: z.ZodString; evidence: z.ZodObject<{ visual: z.ZodOptional<z.ZodString>; walk: z.ZodOptional<z.ZodString>; }, z.core.$strict>; panelVerdict: z.ZodOptional<z.ZodEnum<{ accept: 'accept'; reject: 'reject'; }>>; }, z.core.$strict>>; recorded: z.ZodOptional<z.ZodNumber>; disagreed: z.ZodOptional<z.ZodNumber>; disagreementRate: z.ZodOptional<z.ZodNumber>; reopenedCards: z.ZodOptional<z.ZodArray<z.ZodString>>; unmeasured: z.ZodArray<z.ZodObject<{ area: z.ZodString; reason: z.ZodString; addToMeasure: z.ZodString; }, z.core.$strict>>; }, z.core.$strict>;
export const panelCalibrateSampleRequestSchema: z.ZodObject<{ action: z.ZodLiteral<'sample'>; count: z.ZodOptional<z.ZodNumber>; seed: z.ZodOptional<z.ZodNumber>; }, z.core.$strict>;
export const panelConfigSchema: z.ZodObject<{ personas: z.ZodOptional<z.ZodArray<z.ZodObject<{ id: z.ZodPipe<z.ZodString, z.ZodTransform<string, string>>; modality: z.ZodEnum<{ pointer: 'pointer'; keyboard: 'keyboard'; "screen-reader": 'screen-reader'; "low-vision": 'low-vision'; }>; family: z.ZodOptional<z.ZodPipe<z.ZodString, z.ZodTransform<string, string>>>; name: z.ZodOptional<z.ZodPipe<z.ZodString, z.ZodTransform<string, string>>>; stance: z.ZodOptional<z.ZodPipe<z.ZodString, z.ZodTransform<string, string>>>; card: z.ZodOptional<z.ZodPipe<z.ZodString, z.ZodTransform<string, string>>>; }, z.core.$strict>>>; jobs: z.ZodOptional<z.ZodArray<z.ZodPipe<z.ZodString, z.ZodTransform<string, string>>>>; scenariosDir: z.ZodOptional<z.ZodPipe<z.ZodString, z.ZodTransform<string, string>>>; driver: z.ZodOptional<z.ZodPipe<z.ZodString, z.ZodTransform<string, string>>>; allowUnverifiedLocal: z.ZodOptional<z.ZodBoolean>; changeAuthors: z.ZodOptional<z.ZodRecord<z.ZodPipe<z.ZodString, z.ZodTransform<string, string>>, z.ZodPipe<z.ZodString, z.ZodTransform<string, string>>>>; memberCostUsd: z.ZodOptional<z.ZodNumber>; }, z.core.$strict>;
export const panelReviewBudgetSchema: z.ZodObject<{ maxRounds: z.ZodOptional<z.ZodNumber>; maxCostUsd: z.ZodOptional<z.ZodNumber>; }, z.core.$strict>;
export const panelReviewCapturesSchema: z.ZodObject<{ before: z.ZodOptional<z.ZodString>; after: z.ZodOptional<z.ZodString>; }, z.core.$strict>;
export const panelReviewEscalatedItemSchema: z.ZodObject<{ card: z.ZodString; trigger: z.ZodEnum<{ "split-3-to-2": 'split-3-to-2'; "conflicts-recorded-decision": 'conflicts-recorded-decision'; "no-precedent": 'no-precedent'; "guidance-change": 'guidance-change'; "irreversible-or-default": 'irreversible-or-default'; }>; split: z.ZodOptional<z.ZodString>; question: z.ZodString; evidenceForBothSides: z.ZodObject<{ for: z.ZodArray<z.ZodString>; against: z.ZodArray<z.ZodString>; }, z.core.$strict>; }, z.core.$strict>;
export const panelReviewOverlapSchema: z.ZodObject<{ families: z.ZodArray<z.ZodString>; sharedFindings: z.ZodNumber; uniqueFindings: z.ZodNumber; }, z.core.$strict>;
export const panelReviewProvisionalItemSchema: z.ZodObject<{ item: z.ZodString; summary: z.ZodString; decidedBy: z.ZodObject<{ kind: z.ZodLiteral<'panel'>; reviewers: z.ZodArray<z.ZodString>; split: z.ZodString; }, z.core.$strict>; provisional: z.ZodLiteral<true>; }, z.core.$strict>;
export const panelReviewRequestSchema: z.ZodUnion<readonly [z.ZodObject<{ action: z.ZodOptional<z.ZodLiteral<'review'>>; change: z.ZodString; author: z.ZodOptional<z.ZodString>; jobs: z.ZodArray<z.ZodString>; target: z.ZodString; appDate: z.ZodString; captures: z.ZodOptional<z.ZodObject<{ before: z.ZodOptional<z.ZodString>; after: z.ZodOptional<z.ZodString>; }, z.core.$strict>>; panelSize: z.ZodOptional<z.ZodNumber>; budget: z.ZodOptional<z.ZodObject<{ maxRounds: z.ZodOptional<z.ZodNumber>; maxCostUsd: z.ZodOptional<z.ZodNumber>; }, z.core.$strict>>; baseline: z.ZodOptional<z.ZodString>; }, z.core.$strict>, z.ZodObject<{ action: z.ZodLiteral<'withdraw'>; run: z.ZodString; reason: z.ZodString; }, z.core.$strict>]>;
export const panelReviewResultSchema: z.ZodUnion<readonly [z.ZodObject<{ run: z.ZodString; round: z.ZodNumber; panelSize: z.ZodNumber; walks: z.ZodArray<z.ZodString>; overlap: z.ZodObject<{ families: z.ZodArray<z.ZodString>; sharedFindings: z.ZodNumber; uniqueFindings: z.ZodNumber; }, z.core.$strict>; provisional: z.ZodArray<z.ZodObject<{ item: z.ZodString; summary: z.ZodString; decidedBy: z.ZodObject<{ kind: z.ZodLiteral<'panel'>; reviewers: z.ZodArray<z.ZodString>; split: z.ZodString; }, z.core.$strict>; provisional: z.ZodLiteral<true>; }, z.core.$strict>>; escalated: z.ZodArray<z.ZodObject<{ card: z.ZodString; trigger: z.ZodEnum<{ "split-3-to-2": 'split-3-to-2'; "conflicts-recorded-decision": 'conflicts-recorded-decision'; "no-precedent": 'no-precedent'; "guidance-change": 'guidance-change'; "irreversible-or-default": 'irreversible-or-default'; }>; split: z.ZodOptional<z.ZodString>; question: z.ZodString; evidenceForBothSides: z.ZodObject<{ for: z.ZodArray<z.ZodString>; against: z.ZodArray<z.ZodString>; }, z.core.$strict>; }, z.core.$strict>>; stoppedBy: z.ZodNullable<z.ZodEnum<{ budget: 'budget'; converged: 'converged'; "gate-regression": 'gate-regression'; "no-new-findings": 'no-new-findings'; }>>; nextSteps: z.ZodArray<z.ZodString>; unmeasured: z.ZodArray<z.ZodObject<{ area: z.ZodString; reason: z.ZodString; addToMeasure: z.ZodString; }, z.core.$strict>>; }, z.core.$strict>, z.ZodObject<{ run: z.ZodString; withdrawn: z.ZodLiteral<true>; withdrawnCards: z.ZodArray<z.ZodString>; withdrawnProvisional: z.ZodNumber; preservedDecidedCards: z.ZodArray<z.ZodString>; reason: z.ZodString; }, z.core.$strict>]>;
export const panelReviewRunRequestSchema: z.ZodObject<{ action: z.ZodOptional<z.ZodLiteral<'review'>>; change: z.ZodString; author: z.ZodOptional<z.ZodString>; jobs: z.ZodArray<z.ZodString>; target: z.ZodString; appDate: z.ZodString; captures: z.ZodOptional<z.ZodObject<{ before: z.ZodOptional<z.ZodString>; after: z.ZodOptional<z.ZodString>; }, z.core.$strict>>; panelSize: z.ZodOptional<z.ZodNumber>; budget: z.ZodOptional<z.ZodObject<{ maxRounds: z.ZodOptional<z.ZodNumber>; maxCostUsd: z.ZodOptional<z.ZodNumber>; }, z.core.$strict>>; baseline: z.ZodOptional<z.ZodString>; }, z.core.$strict>;
export const panelReviewRunResultSchema: z.ZodObject<{ run: z.ZodString; round: z.ZodNumber; panelSize: z.ZodNumber; walks: z.ZodArray<z.ZodString>; overlap: z.ZodObject<{ families: z.ZodArray<z.ZodString>; sharedFindings: z.ZodNumber; uniqueFindings: z.ZodNumber; }, z.core.$strict>; provisional: z.ZodArray<z.ZodObject<{ item: z.ZodString; summary: z.ZodString; decidedBy: z.ZodObject<{ kind: z.ZodLiteral<'panel'>; reviewers: z.ZodArray<z.ZodString>; split: z.ZodString; }, z.core.$strict>; provisional: z.ZodLiteral<true>; }, z.core.$strict>>; escalated: z.ZodArray<z.ZodObject<{ card: z.ZodString; trigger: z.ZodEnum<{ "split-3-to-2": 'split-3-to-2'; "conflicts-recorded-decision": 'conflicts-recorded-decision'; "no-precedent": 'no-precedent'; "guidance-change": 'guidance-change'; "irreversible-or-default": 'irreversible-or-default'; }>; split: z.ZodOptional<z.ZodString>; question: z.ZodString; evidenceForBothSides: z.ZodObject<{ for: z.ZodArray<z.ZodString>; against: z.ZodArray<z.ZodString>; }, z.core.$strict>; }, z.core.$strict>>; stoppedBy: z.ZodNullable<z.ZodEnum<{ budget: 'budget'; converged: 'converged'; "gate-regression": 'gate-regression'; "no-new-findings": 'no-new-findings'; }>>; nextSteps: z.ZodArray<z.ZodString>; unmeasured: z.ZodArray<z.ZodObject<{ area: z.ZodString; reason: z.ZodString; addToMeasure: z.ZodString; }, z.core.$strict>>; }, z.core.$strict>;
export const panelReviewWithdrawRequestSchema: z.ZodObject<{ action: z.ZodLiteral<'withdraw'>; run: z.ZodString; reason: z.ZodString; }, z.core.$strict>;
export const panelReviewWithdrawResultSchema: z.ZodObject<{ run: z.ZodString; withdrawn: z.ZodLiteral<true>; withdrawnCards: z.ZodArray<z.ZodString>; withdrawnProvisional: z.ZodNumber; preservedDecidedCards: z.ZodArray<z.ZodString>; reason: z.ZodString; }, z.core.$strict>;
export const panelWalkRecordSchema: z.ZodObject<{ version: z.ZodLiteral<1>; walk: z.ZodString; recordedUtc: z.ZodString; target: z.ZodPipe<z.ZodString, z.ZodTransform<string, string>>; appDate: z.ZodOptional<z.ZodPipe<z.ZodString, z.ZodTransform<string, string>>>; viewport: z.ZodObject<{ width: z.ZodNumber; height: z.ZodNumber; }, z.core.$strict>; allowedTools: z.ZodArray<z.ZodString>; prompt: z.ZodString; endingLine: z.ZodString; transcript: z.ZodString; journal: z.ZodArray<z.ZodObject<{ command: z.ZodString; recordId: z.ZodOptional<z.ZodString>; mutation: z.ZodOptional<z.ZodBoolean>; success: z.ZodBoolean; expectedRefusal: z.ZodOptional<z.ZodBoolean>; undo: z.ZodOptional<z.ZodBoolean>; readOnly: z.ZodOptional<z.ZodBoolean>; }, z.core.$strict>>; expectedSteps: z.ZodArray<z.ZodString>; result: z.ZodObject<{ walk: z.ZodString; job: z.ZodString; persona: z.ZodString; modality: z.ZodEnum<{ pointer: 'pointer'; keyboard: 'keyboard'; "screen-reader": 'screen-reader'; "low-vision": 'low-vision'; }>; ending: z.ZodEnum<{ done: 'done'; stopped: 'stopped'; }>; actions: z.ZodNumber; path: z.ZodObject<{ done: z.ZodBoolean; failed: z.ZodNumber; repeats: z.ZodNumber; outside: z.ZodNumber; deviations: z.ZodNumber; }, z.core.$strict>; findings: z.ZodArray<z.ZodObject<{ summary: z.ZodString; evidence: z.ZodEnum<{ observed: 'observed'; hypothesis: 'hypothesis'; }>; where: z.ZodString; }, z.core.$strict>>; comparison: z.ZodOptional<z.ZodObject<{ baselineWalk: z.ZodString; method: z.ZodLiteral<'blind-pairwise-report'>; worse: z.ZodEnum<{ same: 'same'; baseline: 'baseline'; current: 'current'; }>; why: z.ZodString; }, z.core.$strict>>; unmeasured: z.ZodArray<z.ZodObject<{ area: z.ZodString; reason: z.ZodString; addToMeasure: z.ZodString; }, z.core.$strict>>; }, z.core.$strict>; }, z.core.$strict>;
export const panelWalkRequestSchema: z.ZodObject<{ job: z.ZodPipe<z.ZodString, z.ZodTransform<string, string>>; persona: z.ZodPipe<z.ZodString, z.ZodTransform<string, string>>; modality: z.ZodEnum<{ pointer: 'pointer'; keyboard: 'keyboard'; "screen-reader": 'screen-reader'; "low-vision": 'low-vision'; }>; target: z.ZodPipe<z.ZodString, z.ZodTransform<string, string>>; appDate: z.ZodOptional<z.ZodPipe<z.ZodString, z.ZodTransform<string, string>>>; maxActions: z.ZodOptional<z.ZodNumber>; baselineWalk: z.ZodOptional<z.ZodPipe<z.ZodString, z.ZodTransform<string, string>>>; requestedTools: z.ZodOptional<z.ZodArray<z.ZodPipe<z.ZodString, z.ZodTransform<string, string>>>>; }, z.core.$strict>;
export const panelWalkResultSchema: z.ZodObject<{ walk: z.ZodString; job: z.ZodString; persona: z.ZodString; modality: z.ZodEnum<{ pointer: 'pointer'; keyboard: 'keyboard'; "screen-reader": 'screen-reader'; "low-vision": 'low-vision'; }>; ending: z.ZodEnum<{ done: 'done'; stopped: 'stopped'; }>; actions: z.ZodNumber; path: z.ZodObject<{ done: z.ZodBoolean; failed: z.ZodNumber; repeats: z.ZodNumber; outside: z.ZodNumber; deviations: z.ZodNumber; }, z.core.$strict>; findings: z.ZodArray<z.ZodObject<{ summary: z.ZodString; evidence: z.ZodEnum<{ observed: 'observed'; hypothesis: 'hypothesis'; }>; where: z.ZodString; }, z.core.$strict>>; comparison: z.ZodOptional<z.ZodObject<{ baselineWalk: z.ZodString; method: z.ZodLiteral<'blind-pairwise-report'>; worse: z.ZodEnum<{ same: 'same'; baseline: 'baseline'; current: 'current'; }>; why: z.ZodString; }, z.core.$strict>>; unmeasured: z.ZodArray<z.ZodObject<{ area: z.ZodString; reason: z.ZodString; addToMeasure: z.ZodString; }, z.core.$strict>>; }, z.core.$strict>;
export const patternBatchRefreshResultSchema: z.ZodObject<{ dryRun: z.ZodBoolean; preview: z.ZodOptional<z.ZodArray<z.ZodObject<{ pattern: z.ZodString; name: z.ZodString; file: z.ZodString; tags: z.ZodArray<z.ZodString>; origin: z.ZodObject<{ id: z.ZodString; checkpoint: z.ZodOptional<z.ZodString>; context: z.ZodOptional<z.ZodObject<{ viewport: z.ZodOptional<z.ZodObject<{ width: z.ZodNumber; height: z.ZodNumber; }, z.core.$strict>>; container: z.ZodOptional<z.ZodOptional<z.ZodObject<{ width: z.ZodNumber; height: z.ZodOptional<z.ZodNumber>; }, z.core.$strict>>>; theme: z.ZodOptional<z.ZodEnum<{ light: 'light'; dark: 'dark'; "high-contrast": 'high-contrast'; }>>; pointer: z.ZodOptional<z.ZodOptional<z.ZodEnum<{ coarse: 'coarse'; fine: 'fine'; }>>>; reducedMotion: z.ZodOptional<z.ZodEnum<{ "no-preference": 'no-preference'; reduce: 'reduce'; }>>; motion: z.ZodOptional<z.ZodEnum<{ natural: 'natural'; settled: 'settled'; }>>; themeMedia: z.ZodOptional<z.ZodOptional<z.ZodLiteral<'browser-default'>>>; locale: z.ZodOptional<z.ZodString>; }, z.core.$strict>>; target: z.ZodOptional<z.ZodObject<{ role: z.ZodUnion<readonly [z.ZodString, z.ZodArray<z.ZodString>]>; name: z.ZodOptional<z.ZodString>; nameStartsWith: z.ZodOptional<z.ZodString>; nameContains: z.ZodOptional<z.ZodString>; }, z.core.$strict>>; }, z.core.$strict>; canAutoRefresh: z.ZodBoolean; reason: z.ZodOptional<z.ZodString>; }, z.core.$strict>>>; refreshed: z.ZodArray<z.ZodObject<{ pattern: z.ZodString; implementation: z.ZodString; status: z.ZodEnum<{ complete: 'complete'; draft: 'draft'; }>; lifecycle: z.ZodEnum<{ deprecated: 'deprecated'; stable: 'stable'; preview: 'preview'; }>; replacedBy: z.ZodOptional<z.ZodString>; revision: z.ZodString; fingerprint: z.ZodString; tokens: z.ZodArray<z.ZodString>; themeStylesheet: z.ZodOptional<z.ZodString>; written: z.ZodArray<z.ZodString>; created: z.ZodObject<{ pattern: z.ZodBoolean; copy: z.ZodBoolean; }, z.core.$strict>; stripped: z.ZodArray<z.ZodObject<{ kind: z.ZodEnum<{ script: 'script'; handler: 'handler'; "bound-data": 'bound-data'; "unmanifested-element": 'unmanifested-element'; }>; count: z.ZodNumber; detail: z.ZodOptional<z.ZodString>; }, z.core.$strict>>; remount: z.ZodObject<{ same: z.ZodBoolean; errors: z.ZodArray<z.ZodString>; differences: z.ZodOptional<z.ZodArray<z.ZodString>>; }, z.core.$strict>; screenshot: z.ZodString; gaps: z.ZodArray<z.ZodEnum<{ useWhen: 'useWhen'; avoidWhen: 'avoidWhen'; keep: 'keep'; customize: 'customize'; summary: 'summary'; }>>; }, z.core.$strict>>; downgraded: z.ZodArray<z.ZodObject<{ pattern: z.ZodString; name: z.ZodString; code: z.ZodLiteral<'COPY_DOWNGRADE_REFUSED'>; stripped: z.ZodArray<z.ZodObject<{ kind: z.ZodEnum<{ script: 'script'; handler: 'handler'; "bound-data": 'bound-data'; "unmanifested-element": 'unmanifested-element'; }>; count: z.ZodNumber; detail: z.ZodOptional<z.ZodString>; }, z.core.$strict>>; errors: z.ZodArray<z.ZodString>; differences: z.ZodOptional<z.ZodArray<z.ZodString>>; suggestion: z.ZodOptional<z.ZodString>; }, z.core.$strict>>; failed: z.ZodArray<z.ZodObject<{ pattern: z.ZodString; name: z.ZodString; code: z.ZodString; message: z.ZodString; suggestion: z.ZodOptional<z.ZodString>; }, z.core.$strict>>; }, z.core.$strict>;
export const patternCompareBulkResultSchema: z.ZodObject<{ patterns: z.ZodArray<z.ZodObject<{ pattern: z.ZodString; source: z.ZodObject<{ library: z.ZodString; pattern: z.ZodString; baseVersion: z.ZodString; currentVersion: z.ZodString; }, z.core.$strict>; counts: z.ZodObject<{ changedHere: z.ZodNumber; changedUpstream: z.ZodNumber; changedBoth: z.ZodNumber; droppedHere: z.ZodNumber; addedUpstream: z.ZodNumber; declined: z.ZodNumber; }, z.core.$strict>; waivers: z.ZodNumber; }, z.core.$strict>>; nextSteps: z.ZodArray<z.ZodString>; unmeasured: z.ZodArray<z.ZodObject<{ area: z.ZodString; reason: z.ZodString; addToMeasure: z.ZodString; }, z.core.$strict>>; }, z.core.$strict>;
export const patternCompareRequestSchema: z.ZodObject<{ pattern: z.ZodOptional<z.ZodString>; upstreamVersion: z.ZodOptional<z.ZodString>; onlyChanged: z.ZodOptional<z.ZodBoolean>; }, z.core.$strict>;
export const patternCompareResultSchema: z.ZodUnion<readonly [z.ZodObject<{ pattern: z.ZodString; source: z.ZodObject<{ library: z.ZodString; pattern: z.ZodString; baseVersion: z.ZodString; currentVersion: z.ZodString; }, z.core.$strict>; statements: z.ZodArray<z.ZodObject<{ id: z.ZodString; section: z.ZodEnum<{ useWhen: 'useWhen'; avoidWhen: 'avoidWhen'; keep: 'keep'; customize: 'customize'; }>; status: z.ZodEnum<{ unchanged: 'unchanged'; declined: 'declined'; "changed-here": 'changed-here'; "changed-upstream": 'changed-upstream'; "changed-both": 'changed-both'; "dropped-here": 'dropped-here'; "added-upstream": 'added-upstream'; }>; waiverReason: z.ZodOptional<z.ZodString>; localText: z.ZodOptional<z.ZodString>; upstreamText: z.ZodOptional<z.ZodString>; }, z.core.$strict>>; waivers: z.ZodArray<z.ZodObject<{ id: z.ZodString; reason: z.ZodString; }, z.core.$strict>>; nextSteps: z.ZodArray<z.ZodString>; unmeasured: z.ZodArray<z.ZodObject<{ area: z.ZodString; reason: z.ZodString; addToMeasure: z.ZodString; }, z.core.$strict>>; }, z.core.$strict>, z.ZodObject<{ patterns: z.ZodArray<z.ZodObject<{ pattern: z.ZodString; source: z.ZodObject<{ library: z.ZodString; pattern: z.ZodString; baseVersion: z.ZodString; currentVersion: z.ZodString; }, z.core.$strict>; counts: z.ZodObject<{ changedHere: z.ZodNumber; changedUpstream: z.ZodNumber; changedBoth: z.ZodNumber; droppedHere: z.ZodNumber; addedUpstream: z.ZodNumber; declined: z.ZodNumber; }, z.core.$strict>; waivers: z.ZodNumber; }, z.core.$strict>>; nextSteps: z.ZodArray<z.ZodString>; unmeasured: z.ZodArray<z.ZodObject<{ area: z.ZodString; reason: z.ZodString; addToMeasure: z.ZodString; }, z.core.$strict>>; }, z.core.$strict>]>;
export const patternCompareSingleResultSchema: z.ZodObject<{ pattern: z.ZodString; source: z.ZodObject<{ library: z.ZodString; pattern: z.ZodString; baseVersion: z.ZodString; currentVersion: z.ZodString; }, z.core.$strict>; statements: z.ZodArray<z.ZodObject<{ id: z.ZodString; section: z.ZodEnum<{ useWhen: 'useWhen'; avoidWhen: 'avoidWhen'; keep: 'keep'; customize: 'customize'; }>; status: z.ZodEnum<{ unchanged: 'unchanged'; declined: 'declined'; "changed-here": 'changed-here'; "changed-upstream": 'changed-upstream'; "changed-both": 'changed-both'; "dropped-here": 'dropped-here'; "added-upstream": 'added-upstream'; }>; waiverReason: z.ZodOptional<z.ZodString>; localText: z.ZodOptional<z.ZodString>; upstreamText: z.ZodOptional<z.ZodString>; }, z.core.$strict>>; waivers: z.ZodArray<z.ZodObject<{ id: z.ZodString; reason: z.ZodString; }, z.core.$strict>>; nextSteps: z.ZodArray<z.ZodString>; unmeasured: z.ZodArray<z.ZodObject<{ area: z.ZodString; reason: z.ZodString; addToMeasure: z.ZodString; }, z.core.$strict>>; }, z.core.$strict>;
export const patternCompareStatementSchema: z.ZodObject<{ id: z.ZodString; section: z.ZodEnum<{ useWhen: 'useWhen'; avoidWhen: 'avoidWhen'; keep: 'keep'; customize: 'customize'; }>; status: z.ZodEnum<{ unchanged: 'unchanged'; declined: 'declined'; "changed-here": 'changed-here'; "changed-upstream": 'changed-upstream'; "changed-both": 'changed-both'; "dropped-here": 'dropped-here'; "added-upstream": 'added-upstream'; }>; waiverReason: z.ZodOptional<z.ZodString>; localText: z.ZodOptional<z.ZodString>; upstreamText: z.ZodOptional<z.ZodString>; }, z.core.$strict>;
export const patternCompareStatusSchema: z.ZodEnum<{ unchanged: 'unchanged'; declined: 'declined'; "changed-here": 'changed-here'; "changed-upstream": 'changed-upstream'; "changed-both": 'changed-both'; "dropped-here": 'dropped-here'; "added-upstream": 'added-upstream'; }>;
export const patternCoverageSchema: z.ZodObject<{ obligations: z.ZodLiteral<'patterns@1'>; complete: z.ZodBoolean; reason: z.ZodOptional<z.ZodString>; implementations: z.ZodArray<z.ZodObject<{ patternLibrary: z.ZodString; pattern: z.ZodString; kind: z.ZodEnum<{ component: 'component'; copy: 'copy'; case: 'case'; }>; tag: z.ZodOptional<z.ZodString>; name: z.ZodOptional<z.ZodString>; case: z.ZodOptional<z.ZodString>; contexts: z.ZodOptional<z.ZodObject<{ viewport: z.ZodOptional<z.ZodObject<{ minWidth: z.ZodOptional<z.ZodNumber>; maxWidth: z.ZodOptional<z.ZodNumber>; minHeight: z.ZodOptional<z.ZodNumber>; maxHeight: z.ZodOptional<z.ZodNumber>; }, z.core.$strict>>; themes: z.ZodOptional<z.ZodArray<z.ZodEnum<{ light: 'light'; dark: 'dark'; "high-contrast": 'high-contrast'; }>>>; reason: z.ZodString; }, z.core.$strict>>; keep: z.ZodArray<z.ZodObject<{ id: z.ZodString; level: z.ZodEnum<{ verified: 'verified'; missing: 'missing'; "out-of-context": 'out-of-context'; ungated: 'ungated'; }>; reason: z.ZodOptional<z.ZodString>; }, z.core.$strict>>; }, z.core.$strict>>; counts: z.ZodObject<{ verified: z.ZodNumber; missing: z.ZodNumber; ungated: z.ZodNumber; 'out-of-context': z.ZodNumber; }, z.core.$strict>; }, z.core.$strict>;
export const patternForkRequestSchema: z.ZodObject<{ source: z.ZodString; target: z.ZodOptional<z.ZodString>; bind: z.ZodOptional<z.ZodBoolean>; }, z.core.$strict>;
export const patternForkResultSchema: z.ZodObject<{ pattern: z.ZodString; path: z.ZodString; approvalStatus: z.ZodLiteral<'proposed'>; derivedFrom: z.ZodObject<{ library: z.ZodString; pattern: z.ZodString; version: z.ZodString; revision: z.ZodString; statements: z.ZodRecord<z.ZodString, z.ZodString>; declined: z.ZodOptional<z.ZodRecord<z.ZodString, z.ZodString>>; }, z.core.$strict>; bindingStatus: z.ZodEnum<{ "pending-approval": 'pending-approval'; unbound: 'unbound'; }>; card: z.ZodString; nextSteps: z.ZodArray<z.ZodString>; }, z.core.$strict>;
export const patternMergeRequestSchema: z.ZodObject<{ pattern: z.ZodString; upstreamVersion: z.ZodOptional<z.ZodString>; accept: z.ZodOptional<z.ZodArray<z.ZodString>>; decline: z.ZodOptional<z.ZodArray<z.ZodString>>; waivers: z.ZodOptional<z.ZodArray<z.ZodObject<{ id: z.ZodString; reason: z.ZodString; }, z.core.$strict>>>; resolutions: z.ZodOptional<z.ZodArray<z.ZodObject<{ id: z.ZodString; text: z.ZodString; gate: z.ZodOptional<z.ZodString>; setup: z.ZodOptional<z.ZodString>; }, z.core.$strict>>>; }, z.core.$strict>;
export const patternMergeResolutionSchema: z.ZodObject<{ id: z.ZodString; text: z.ZodString; gate: z.ZodOptional<z.ZodString>; setup: z.ZodOptional<z.ZodString>; }, z.core.$strict>;
export const patternMergeResultSchema: z.ZodObject<{ pattern: z.ZodString; card: z.ZodString; upstreamVersion: z.ZodString; upstreamDigests: z.ZodRecord<z.ZodString, z.ZodString>; accepted: z.ZodArray<z.ZodString>; declined: z.ZodArray<z.ZodString>; stagedStatus: z.ZodLiteral<'proposed'>; nextSteps: z.ZodArray<z.ZodString>; }, z.core.$strict>;
export function patternSaveModeProblems(request: { pattern?: unknown; name?: unknown; id?: unknown; target?: unknown; point?: unknown; checkpoint?: unknown; context?: unknown; setup?: unknown; createPattern?: unknown; replace?: unknown; lifecycle?: unknown; replacedBy?: unknown; changeNote?: unknown; refreshStale?: unknown; dryRun?: unknown; }): string[];
export const patternSaveOutputSchema: z.ZodUnion<readonly [z.ZodObject<{ pattern: z.ZodString; implementation: z.ZodString; status: z.ZodEnum<{ complete: 'complete'; draft: 'draft'; }>; lifecycle: z.ZodEnum<{ deprecated: 'deprecated'; stable: 'stable'; preview: 'preview'; }>; replacedBy: z.ZodOptional<z.ZodString>; revision: z.ZodString; fingerprint: z.ZodString; tokens: z.ZodArray<z.ZodString>; themeStylesheet: z.ZodOptional<z.ZodString>; written: z.ZodArray<z.ZodString>; created: z.ZodObject<{ pattern: z.ZodBoolean; copy: z.ZodBoolean; }, z.core.$strict>; stripped: z.ZodArray<z.ZodObject<{ kind: z.ZodEnum<{ script: 'script'; handler: 'handler'; "bound-data": 'bound-data'; "unmanifested-element": 'unmanifested-element'; }>; count: z.ZodNumber; detail: z.ZodOptional<z.ZodString>; }, z.core.$strict>>; remount: z.ZodObject<{ same: z.ZodBoolean; errors: z.ZodArray<z.ZodString>; differences: z.ZodOptional<z.ZodArray<z.ZodString>>; }, z.core.$strict>; screenshot: z.ZodString; gaps: z.ZodArray<z.ZodEnum<{ useWhen: 'useWhen'; avoidWhen: 'avoidWhen'; keep: 'keep'; customize: 'customize'; summary: 'summary'; }>>; }, z.core.$strict>, z.ZodObject<{ dryRun: z.ZodBoolean; preview: z.ZodOptional<z.ZodArray<z.ZodObject<{ pattern: z.ZodString; name: z.ZodString; file: z.ZodString; tags: z.ZodArray<z.ZodString>; origin: z.ZodObject<{ id: z.ZodString; checkpoint: z.ZodOptional<z.ZodString>; context: z.ZodOptional<z.ZodObject<{ viewport: z.ZodOptional<z.ZodObject<{ width: z.ZodNumber; height: z.ZodNumber; }, z.core.$strict>>; container: z.ZodOptional<z.ZodOptional<z.ZodObject<{ width: z.ZodNumber; height: z.ZodOptional<z.ZodNumber>; }, z.core.$strict>>>; theme: z.ZodOptional<z.ZodEnum<{ light: 'light'; dark: 'dark'; "high-contrast": 'high-contrast'; }>>; pointer: z.ZodOptional<z.ZodOptional<z.ZodEnum<{ coarse: 'coarse'; fine: 'fine'; }>>>; reducedMotion: z.ZodOptional<z.ZodEnum<{ "no-preference": 'no-preference'; reduce: 'reduce'; }>>; motion: z.ZodOptional<z.ZodEnum<{ natural: 'natural'; settled: 'settled'; }>>; themeMedia: z.ZodOptional<z.ZodOptional<z.ZodLiteral<'browser-default'>>>; locale: z.ZodOptional<z.ZodString>; }, z.core.$strict>>; target: z.ZodOptional<z.ZodObject<{ role: z.ZodUnion<readonly [z.ZodString, z.ZodArray<z.ZodString>]>; name: z.ZodOptional<z.ZodString>; nameStartsWith: z.ZodOptional<z.ZodString>; nameContains: z.ZodOptional<z.ZodString>; }, z.core.$strict>>; }, z.core.$strict>; canAutoRefresh: z.ZodBoolean; reason: z.ZodOptional<z.ZodString>; }, z.core.$strict>>>; refreshed: z.ZodArray<z.ZodObject<{ pattern: z.ZodString; implementation: z.ZodString; status: z.ZodEnum<{ complete: 'complete'; draft: 'draft'; }>; lifecycle: z.ZodEnum<{ deprecated: 'deprecated'; stable: 'stable'; preview: 'preview'; }>; replacedBy: z.ZodOptional<z.ZodString>; revision: z.ZodString; fingerprint: z.ZodString; tokens: z.ZodArray<z.ZodString>; themeStylesheet: z.ZodOptional<z.ZodString>; written: z.ZodArray<z.ZodString>; created: z.ZodObject<{ pattern: z.ZodBoolean; copy: z.ZodBoolean; }, z.core.$strict>; stripped: z.ZodArray<z.ZodObject<{ kind: z.ZodEnum<{ script: 'script'; handler: 'handler'; "bound-data": 'bound-data'; "unmanifested-element": 'unmanifested-element'; }>; count: z.ZodNumber; detail: z.ZodOptional<z.ZodString>; }, z.core.$strict>>; remount: z.ZodObject<{ same: z.ZodBoolean; errors: z.ZodArray<z.ZodString>; differences: z.ZodOptional<z.ZodArray<z.ZodString>>; }, z.core.$strict>; screenshot: z.ZodString; gaps: z.ZodArray<z.ZodEnum<{ useWhen: 'useWhen'; avoidWhen: 'avoidWhen'; keep: 'keep'; customize: 'customize'; summary: 'summary'; }>>; }, z.core.$strict>>; downgraded: z.ZodArray<z.ZodObject<{ pattern: z.ZodString; name: z.ZodString; code: z.ZodLiteral<'COPY_DOWNGRADE_REFUSED'>; stripped: z.ZodArray<z.ZodObject<{ kind: z.ZodEnum<{ script: 'script'; handler: 'handler'; "bound-data": 'bound-data'; "unmanifested-element": 'unmanifested-element'; }>; count: z.ZodNumber; detail: z.ZodOptional<z.ZodString>; }, z.core.$strict>>; errors: z.ZodArray<z.ZodString>; differences: z.ZodOptional<z.ZodArray<z.ZodString>>; suggestion: z.ZodOptional<z.ZodString>; }, z.core.$strict>>; failed: z.ZodArray<z.ZodObject<{ pattern: z.ZodString; name: z.ZodString; code: z.ZodString; message: z.ZodString; suggestion: z.ZodOptional<z.ZodString>; }, z.core.$strict>>; }, z.core.$strict>]>;
export const patternSaveRequestSchema: z.ZodObject<{ pattern: z.ZodOptional<z.ZodString>; name: z.ZodOptional<z.ZodString>; id: z.ZodOptional<z.ZodString>; target: z.ZodOptional<z.ZodObject<{ role: z.ZodUnion<readonly [z.ZodString, z.ZodArray<z.ZodString>]>; name: z.ZodOptional<z.ZodString>; nameStartsWith: z.ZodOptional<z.ZodString>; nameContains: z.ZodOptional<z.ZodString>; }, z.core.$strict>>; point: z.ZodOptional<z.ZodString>; checkpoint: z.ZodOptional<z.ZodString>; context: z.ZodOptional<z.ZodObject<{ viewport: z.ZodOptional<z.ZodObject<{ width: z.ZodNumber; height: z.ZodNumber; }, z.core.$strict>>; container: z.ZodOptional<z.ZodOptional<z.ZodObject<{ width: z.ZodNumber; height: z.ZodOptional<z.ZodNumber>; }, z.core.$strict>>>; theme: z.ZodOptional<z.ZodEnum<{ light: 'light'; dark: 'dark'; "high-contrast": 'high-contrast'; }>>; pointer: z.ZodOptional<z.ZodOptional<z.ZodEnum<{ coarse: 'coarse'; fine: 'fine'; }>>>; reducedMotion: z.ZodOptional<z.ZodEnum<{ "no-preference": 'no-preference'; reduce: 'reduce'; }>>; motion: z.ZodOptional<z.ZodEnum<{ natural: 'natural'; settled: 'settled'; }>>; themeMedia: z.ZodOptional<z.ZodOptional<z.ZodLiteral<'browser-default'>>>; locale: z.ZodOptional<z.ZodString>; }, z.core.$strict>>; setup: z.ZodOptional<z.ZodString>; createPattern: z.ZodOptional<z.ZodBoolean>; replace: z.ZodOptional<z.ZodBoolean>; allowDowngrade: z.ZodOptional<z.ZodBoolean>; changeNote: z.ZodOptional<z.ZodString>; lifecycle: z.ZodOptional<z.ZodEnum<{ deprecated: 'deprecated'; stable: 'stable'; preview: 'preview'; }>>; replacedBy: z.ZodOptional<z.ZodString>; refreshStale: z.ZodOptional<z.ZodBoolean>; dryRun: z.ZodOptional<z.ZodBoolean>; }, z.core.$strict>;
export const patternSaveResultSchema: z.ZodObject<{ pattern: z.ZodString; implementation: z.ZodString; status: z.ZodEnum<{ complete: 'complete'; draft: 'draft'; }>; lifecycle: z.ZodEnum<{ deprecated: 'deprecated'; stable: 'stable'; preview: 'preview'; }>; replacedBy: z.ZodOptional<z.ZodString>; revision: z.ZodString; fingerprint: z.ZodString; tokens: z.ZodArray<z.ZodString>; themeStylesheet: z.ZodOptional<z.ZodString>; written: z.ZodArray<z.ZodString>; created: z.ZodObject<{ pattern: z.ZodBoolean; copy: z.ZodBoolean; }, z.core.$strict>; stripped: z.ZodArray<z.ZodObject<{ kind: z.ZodEnum<{ script: 'script'; handler: 'handler'; "bound-data": 'bound-data'; "unmanifested-element": 'unmanifested-element'; }>; count: z.ZodNumber; detail: z.ZodOptional<z.ZodString>; }, z.core.$strict>>; remount: z.ZodObject<{ same: z.ZodBoolean; errors: z.ZodArray<z.ZodString>; differences: z.ZodOptional<z.ZodArray<z.ZodString>>; }, z.core.$strict>; screenshot: z.ZodString; gaps: z.ZodArray<z.ZodEnum<{ useWhen: 'useWhen'; avoidWhen: 'avoidWhen'; keep: 'keep'; customize: 'customize'; summary: 'summary'; }>>; }, z.core.$strict>;
export const patternStatementSectionSchema: z.ZodEnum<{ useWhen: 'useWhen'; avoidWhen: 'avoidWhen'; keep: 'keep'; customize: 'customize'; }>;
export const personaDefinitionSchema: z.ZodObject<{ id: z.ZodPipe<z.ZodString, z.ZodTransform<string, string>>; modality: z.ZodEnum<{ pointer: 'pointer'; keyboard: 'keyboard'; "screen-reader": 'screen-reader'; "low-vision": 'low-vision'; }>; family: z.ZodOptional<z.ZodPipe<z.ZodString, z.ZodTransform<string, string>>>; name: z.ZodOptional<z.ZodPipe<z.ZodString, z.ZodTransform<string, string>>>; stance: z.ZodOptional<z.ZodPipe<z.ZodString, z.ZodTransform<string, string>>>; card: z.ZodOptional<z.ZodPipe<z.ZodString, z.ZodTransform<string, string>>>; }, z.core.$strict>;
export const pointCheckRequestSchema: z.ZodObject<{ id: z.ZodString; timeoutMs: z.ZodOptional<z.ZodNumber>; }, z.core.$strict>;
export const pointCheckResultSchema: z.ZodObject<{ status: z.ZodEnum<{ current: 'current'; stale: 'stale'; }>; changed: z.ZodArray<z.ZodString>; }, z.core.$strict>;
export const pointContextInputSchema: z.ZodObject<{ viewport: z.ZodOptional<z.ZodUnion<readonly [z.ZodObject<{ width: z.ZodNumber; height: z.ZodNumber; }, z.core.$strict>, z.ZodString]>>; container: z.ZodOptional<z.ZodUnion<readonly [z.ZodObject<{ width: z.ZodNumber; height: z.ZodOptional<z.ZodNumber>; }, z.core.$strict>, z.ZodString]>>; theme: z.ZodOptional<z.ZodEnum<{ light: 'light'; dark: 'dark'; "high-contrast": 'high-contrast'; }>>; locale: z.ZodOptional<z.ZodString>; pointer: z.ZodOptional<z.ZodOptional<z.ZodEnum<{ coarse: 'coarse'; fine: 'fine'; }>>>; reducedMotion: z.ZodOptional<z.ZodEnum<{ "no-preference": 'no-preference'; reduce: 'reduce'; }>>; motion: z.ZodOptional<z.ZodEnum<{ natural: 'natural'; settled: 'settled'; }>>; themeMedia: z.ZodOptional<z.ZodLiteral<'browser-default'>>; }, z.core.$strict>;
export const pointMoveDirectionSchema: z.ZodEnum<{ component: 'component'; parent: 'parent'; child: 'child'; next: 'next'; previous: 'previous'; }>;
export const pointMoveRequestSchema: z.ZodObject<{ id: z.ZodString; to: z.ZodEnum<{ component: 'component'; parent: 'parent'; child: 'child'; next: 'next'; previous: 'previous'; }>; index: z.ZodOptional<z.ZodNumber>; timeoutMs: z.ZodOptional<z.ZodNumber>; }, z.core.$strict>;
export const pointRequestSchema: z.ZodObject<{ pointer: z.ZodOptional<z.ZodString>; id: z.ZodOptional<z.ZodString>; context: z.ZodOptional<z.ZodObject<{ viewport: z.ZodOptional<z.ZodUnion<readonly [z.ZodObject<{ width: z.ZodNumber; height: z.ZodNumber; }, z.core.$strict>, z.ZodString]>>; container: z.ZodOptional<z.ZodUnion<readonly [z.ZodObject<{ width: z.ZodNumber; height: z.ZodOptional<z.ZodNumber>; }, z.core.$strict>, z.ZodString]>>; theme: z.ZodOptional<z.ZodEnum<{ light: 'light'; dark: 'dark'; "high-contrast": 'high-contrast'; }>>; locale: z.ZodOptional<z.ZodString>; pointer: z.ZodOptional<z.ZodOptional<z.ZodEnum<{ coarse: 'coarse'; fine: 'fine'; }>>>; reducedMotion: z.ZodOptional<z.ZodEnum<{ "no-preference": 'no-preference'; reduce: 'reduce'; }>>; motion: z.ZodOptional<z.ZodEnum<{ natural: 'natural'; settled: 'settled'; }>>; themeMedia: z.ZodOptional<z.ZodLiteral<'browser-default'>>; }, z.core.$strict>>; checkpoint: z.ZodOptional<z.ZodString>; target: z.ZodOptional<z.ZodUnion<readonly [z.ZodObject<{ selector: z.ZodString; }, z.core.$strict>, z.ZodObject<{ role: z.ZodString; name: z.ZodOptional<z.ZodString>; }, z.core.$strict>]>>; timeoutMs: z.ZodOptional<z.ZodNumber>; }, z.core.$strict>;
export const pointResultSchema: z.ZodObject<{ point: z.ZodObject<{ id: z.ZodString; specimen: z.ZodString; checkpoint: z.ZodOptional<z.ZodString>; context: z.ZodRecord<z.ZodString, z.ZodString>; element: z.ZodObject<{ ref: z.ZodString; tag: z.ZodString; text: z.ZodString; box: z.ZodObject<{ x: z.ZodNumber; y: z.ZodNumber; width: z.ZodNumber; height: z.ZodNumber; }, z.core.$strict>; }, z.core.$strict>; accessible: z.ZodObject<{ role: z.ZodOptional<z.ZodString>; name: z.ZodOptional<z.ZodString>; from: z.ZodOptional<z.ZodString>; }, z.core.$strict>; identity: z.ZodObject<{ strongest: z.ZodEnum<{ "role-name": 'role-name'; "component-position": 'component-position'; ref: 'ref'; }>; roleName: z.ZodOptional<z.ZodObject<{ role: z.ZodString; name: z.ZodString; }, z.core.$strict>>; componentPosition: z.ZodOptional<z.ZodObject<{ tag: z.ZodString; index: z.ZodNumber; }, z.core.$strict>>; ref: z.ZodString; }, z.core.$strict>; component: z.ZodOptional<z.ZodObject<{ tag: z.ZodString; module: z.ZodOptional<z.ZodString>; }, z.core.$strict>>; source: z.ZodObject<{ specimen: z.ZodObject<{ module: z.ZodString; exportName: z.ZodString; }, z.core.$strict>; component: z.ZodOptional<z.ZodObject<{ module: z.ZodString; }, z.core.$strict>>; revision: z.ZodOptional<z.ZodString>; digest: z.ZodOptional<z.ZodString>; digests: z.ZodRecord<z.ZodString, z.ZodString>; }, z.core.$strict>; ancestors: z.ZodArray<z.ZodObject<{ tag: z.ZodString; role: z.ZodOptional<z.ZodString>; name: z.ZodOptional<z.ZodString>; }, z.core.$strict>>; neighbourhood: z.ZodObject<{ pageData: z.ZodLiteral<true>; parent: z.ZodOptional<z.ZodObject<{ tag: z.ZodString; role: z.ZodOptional<z.ZodString>; name: z.ZodOptional<z.ZodString>; }, z.core.$strict>>; siblings: z.ZodArray<z.ZodObject<{ tag: z.ZodString; role: z.ZodOptional<z.ZodString>; name: z.ZodOptional<z.ZodString>; }, z.core.$strict>>; children: z.ZodArray<z.ZodObject<{ tag: z.ZodString; role: z.ZodOptional<z.ZodString>; name: z.ZodOptional<z.ZodString>; }, z.core.$strict>>; omitted: z.ZodObject<{ siblings: z.ZodNumber; children: z.ZodNumber; }, z.core.$strict>; }, z.core.$strict>; pin: z.ZodObject<{ x: z.ZodNumber; y: z.ZodNumber; }, z.core.$strict>; check: z.ZodObject<{ command: z.ZodLiteral<'specimen-point-check'>; when: z.ZodLiteral<'before editing source for this point'>; }, z.core.$strict>; }, z.core.$strict>; }, z.core.$strict>;
export const pointSchema: z.ZodObject<{ id: z.ZodString; specimen: z.ZodString; checkpoint: z.ZodOptional<z.ZodString>; context: z.ZodRecord<z.ZodString, z.ZodString>; element: z.ZodObject<{ ref: z.ZodString; tag: z.ZodString; text: z.ZodString; box: z.ZodObject<{ x: z.ZodNumber; y: z.ZodNumber; width: z.ZodNumber; height: z.ZodNumber; }, z.core.$strict>; }, z.core.$strict>; accessible: z.ZodObject<{ role: z.ZodOptional<z.ZodString>; name: z.ZodOptional<z.ZodString>; from: z.ZodOptional<z.ZodString>; }, z.core.$strict>; identity: z.ZodObject<{ strongest: z.ZodEnum<{ "role-name": 'role-name'; "component-position": 'component-position'; ref: 'ref'; }>; roleName: z.ZodOptional<z.ZodObject<{ role: z.ZodString; name: z.ZodString; }, z.core.$strict>>; componentPosition: z.ZodOptional<z.ZodObject<{ tag: z.ZodString; index: z.ZodNumber; }, z.core.$strict>>; ref: z.ZodString; }, z.core.$strict>; component: z.ZodOptional<z.ZodObject<{ tag: z.ZodString; module: z.ZodOptional<z.ZodString>; }, z.core.$strict>>; source: z.ZodObject<{ specimen: z.ZodObject<{ module: z.ZodString; exportName: z.ZodString; }, z.core.$strict>; component: z.ZodOptional<z.ZodObject<{ module: z.ZodString; }, z.core.$strict>>; revision: z.ZodOptional<z.ZodString>; digest: z.ZodOptional<z.ZodString>; digests: z.ZodRecord<z.ZodString, z.ZodString>; }, z.core.$strict>; ancestors: z.ZodArray<z.ZodObject<{ tag: z.ZodString; role: z.ZodOptional<z.ZodString>; name: z.ZodOptional<z.ZodString>; }, z.core.$strict>>; neighbourhood: z.ZodObject<{ pageData: z.ZodLiteral<true>; parent: z.ZodOptional<z.ZodObject<{ tag: z.ZodString; role: z.ZodOptional<z.ZodString>; name: z.ZodOptional<z.ZodString>; }, z.core.$strict>>; siblings: z.ZodArray<z.ZodObject<{ tag: z.ZodString; role: z.ZodOptional<z.ZodString>; name: z.ZodOptional<z.ZodString>; }, z.core.$strict>>; children: z.ZodArray<z.ZodObject<{ tag: z.ZodString; role: z.ZodOptional<z.ZodString>; name: z.ZodOptional<z.ZodString>; }, z.core.$strict>>; omitted: z.ZodObject<{ siblings: z.ZodNumber; children: z.ZodNumber; }, z.core.$strict>; }, z.core.$strict>; pin: z.ZodObject<{ x: z.ZodNumber; y: z.ZodNumber; }, z.core.$strict>; check: z.ZodObject<{ command: z.ZodLiteral<'specimen-point-check'>; when: z.ZodLiteral<'before editing source for this point'>; }, z.core.$strict>; }, z.core.$strict>;
export const profileRequestSchema: z.ZodObject<{ id: z.ZodOptional<z.ZodString>; filter: z.ZodOptional<z.ZodObject<{ ids: z.ZodOptional<z.ZodArray<z.ZodString>>; file: z.ZodOptional<z.ZodString>; tags: z.ZodOptional<z.ZodArray<z.ZodString>>; match: z.ZodOptional<z.ZodString>; kind: z.ZodOptional<z.ZodArray<z.ZodEnum<{ story: 'story'; gate: 'gate'; native: 'native'; }>>>; pattern: z.ZodOptional<z.ZodString>; }, z.core.$strict>>; runs: z.ZodOptional<z.ZodNumber>; checkpoint: z.ZodOptional<z.ZodString>; context: z.ZodOptional<z.ZodObject<{ viewport: z.ZodOptional<z.ZodObject<{ width: z.ZodNumber; height: z.ZodNumber; }, z.core.$strict>>; container: z.ZodOptional<z.ZodOptional<z.ZodObject<{ width: z.ZodNumber; height: z.ZodOptional<z.ZodNumber>; }, z.core.$strict>>>; theme: z.ZodOptional<z.ZodEnum<{ light: 'light'; dark: 'dark'; "high-contrast": 'high-contrast'; }>>; pointer: z.ZodOptional<z.ZodOptional<z.ZodEnum<{ coarse: 'coarse'; fine: 'fine'; }>>>; reducedMotion: z.ZodOptional<z.ZodEnum<{ "no-preference": 'no-preference'; reduce: 'reduce'; }>>; motion: z.ZodOptional<z.ZodEnum<{ natural: 'natural'; settled: 'settled'; }>>; themeMedia: z.ZodOptional<z.ZodOptional<z.ZodLiteral<'browser-default'>>>; locale: z.ZodOptional<z.ZodString>; }, z.core.$strict>>; timeoutMs: z.ZodOptional<z.ZodNumber>; }, z.core.$strict>;
export const profileRunSchema: z.ZodObject<{ reports: z.ZodArray<z.ZodObject<{ id: z.ZodString; checkpoint: z.ZodString; runs: z.ZodNumber; viewport: z.ZodNullable<z.ZodString>; browser: z.ZodNullable<z.ZodString>; samples: z.ZodArray<z.ZodObject<{ firstContentfulPaintMs: z.ZodNullable<z.ZodNumber>; domContentLoadedMs: z.ZodNumber; loadMs: z.ZodNumber; readyMs: z.ZodNumber; captureMs: z.ZodNumber; totalElements: z.ZodNumber; customElements: z.ZodNumber; shadowHosts: z.ZodNumber; requestCount: z.ZodNumber; transferSizeBytes: z.ZodNumber; usedJSHeapSizeBytes: z.ZodNumber; consoleErrors: z.ZodNumber; consoleWarnings: z.ZodNumber; }, z.core.$strict>>; summary: z.ZodNullable<z.ZodObject<{ paints: z.ZodObject<{ firstContentfulPaintMs: z.ZodNullable<z.ZodObject<{ min: z.ZodNumber; median: z.ZodNumber; max: z.ZodNumber; }, z.core.$strict>>; }, z.core.$strict>; timings: z.ZodObject<{ domContentLoadedMs: z.ZodNullable<z.ZodObject<{ min: z.ZodNumber; median: z.ZodNumber; max: z.ZodNumber; }, z.core.$strict>>; loadMs: z.ZodNullable<z.ZodObject<{ min: z.ZodNumber; median: z.ZodNumber; max: z.ZodNumber; }, z.core.$strict>>; readyMs: z.ZodNullable<z.ZodObject<{ min: z.ZodNumber; median: z.ZodNumber; max: z.ZodNumber; }, z.core.$strict>>; captureMs: z.ZodNullable<z.ZodObject<{ min: z.ZodNumber; median: z.ZodNumber; max: z.ZodNumber; }, z.core.$strict>>; }, z.core.$strict>; dom: z.ZodObject<{ totalElements: z.ZodNullable<z.ZodObject<{ min: z.ZodNumber; median: z.ZodNumber; max: z.ZodNumber; }, z.core.$strict>>; customElements: z.ZodNullable<z.ZodObject<{ min: z.ZodNumber; median: z.ZodNumber; max: z.ZodNumber; }, z.core.$strict>>; shadowHosts: z.ZodNullable<z.ZodObject<{ min: z.ZodNumber; median: z.ZodNumber; max: z.ZodNumber; }, z.core.$strict>>; }, z.core.$strict>; resources: z.ZodObject<{ requestCount: z.ZodNullable<z.ZodObject<{ min: z.ZodNumber; median: z.ZodNumber; max: z.ZodNumber; }, z.core.$strict>>; transferSizeBytes: z.ZodNullable<z.ZodObject<{ min: z.ZodNumber; median: z.ZodNumber; max: z.ZodNumber; }, z.core.$strict>>; }, z.core.$strict>; memory: z.ZodObject<{ usedJSHeapSizeBytes: z.ZodNullable<z.ZodObject<{ min: z.ZodNumber; median: z.ZodNumber; max: z.ZodNumber; }, z.core.$strict>>; }, z.core.$strict>; console: z.ZodObject<{ errorCount: z.ZodNumber; warningCount: z.ZodNumber; }, z.core.$strict>; }, z.core.$strict>>; flags: z.ZodArray<z.ZodObject<{ code: z.ZodString; severity: z.ZodEnum<{ warning: 'warning'; high: 'high'; }>; message: z.ZodString; }, z.core.$strict>>; comparison: z.ZodNullable<z.ZodObject<{ status: z.ZodEnum<{ passed: 'passed'; failed: 'failed'; warnings: 'warnings'; "not-comparable": 'not-comparable'; }>; reason: z.ZodOptional<z.ZodString>; baseline: z.ZodObject<{ capturedAt: z.ZodString; runs: z.ZodNumber; runner: z.ZodNullable<z.ZodString>; }, z.core.$strict>; errors: z.ZodArray<z.ZodObject<{ code: z.ZodString; metric: z.ZodString; current: z.ZodNumber; allowed: z.ZodNumber; message: z.ZodString; }, z.core.$strict>>; warnings: z.ZodArray<z.ZodObject<{ code: z.ZodString; metric: z.ZodString; current: z.ZodNumber; allowed: z.ZodNumber; message: z.ZodString; }, z.core.$strict>>; }, z.core.$strict>>; provenance: z.ZodObject<{ runner: z.ZodString; capturedAt: z.ZodString; source: z.ZodNullable<z.ZodObject<{ revision: z.ZodNullable<z.ZodString>; dirty: z.ZodNullable<z.ZodBoolean>; }, z.core.$strict>>; }, z.core.$strict>; error: z.ZodOptional<z.ZodString>; }, z.core.$strict>>; counts: z.ZodObject<{ total: z.ZodNumber; passed: z.ZodNumber; warnings: z.ZodNumber; failed: z.ZodNumber; notComparable: z.ZodNumber; noBaseline: z.ZodNumber; errored: z.ZodNumber; }, z.core.$strict>; orphanedBaselines: z.ZodArray<z.ZodString>; elapsedMs: z.ZodNumber; }, z.core.$strict>;
export const refusalScopeSchema: z.ZodEnum<{ unsafe: 'unsafe'; "wrong-for-context": 'wrong-for-context'; "not-a-priority": 'not-a-priority'; }>;
export const reviewBlockingItemSchema: z.ZodObject<{ kind: z.ZodEnum<{ rejected: 'rejected'; unavailable: 'unavailable'; "axe-failed": 'axe-failed'; }>; ids: z.ZodArray<z.ZodString>; item: z.ZodOptional<z.ZodString>; reason: z.ZodOptional<z.ZodString>; violations: z.ZodOptional<z.ZodArray<z.ZodString>>; }, z.core.$strict>;
export const reviewOpenItemSchema: z.ZodObject<{ item: z.ZodString; kind: z.ZodEnum<{ changed: 'changed'; "insufficient-evidence": 'insufficient-evidence'; "incomplete-check": 'incomplete-check'; }>; ids: z.ZodArray<z.ZodString>; cause: z.ZodOptional<z.ZodObject<{ channel: z.ZodEnum<{ dom: 'dom'; a11y: 'a11y'; layout: 'layout'; styles: 'styles'; state: 'state'; events: 'events'; }>; target: z.ZodOptional<z.ZodString>; property: z.ZodOptional<z.ZodString>; left: z.ZodOptional<z.ZodUnknown>; right: z.ZodOptional<z.ZodUnknown>; }, z.core.$strict>>; check: z.ZodOptional<z.ZodString>; limitation: z.ZodOptional<z.ZodString>; question: z.ZodString; options: z.ZodTuple<[z.ZodLiteral<'accept'>, z.ZodLiteral<'reject'>], null>; captures: z.ZodArray<z.ZodObject<{ key: z.ZodString; before: z.ZodOptional<z.ZodString>; after: z.ZodString; }, z.core.$strict>>; decisions: z.ZodArray<z.ZodObject<{ decision: z.ZodString; reason: z.ZodString; }, z.core.$strict>>; note: z.ZodOptional<z.ZodString>; }, z.core.$strict>;
export const reviewRequestSchema: z.ZodObject<{ before: z.ZodString; after: z.ZodString; ids: z.ZodOptional<z.ZodArray<z.ZodString>>; }, z.core.$strict>;
export const reviewResultSchema: z.ZodObject<{ before: z.ZodObject<{ set: z.ZodString; label: z.ZodOptional<z.ZodString>; revision: z.ZodNullable<z.ZodString>; dirty: z.ZodNullable<z.ZodBoolean>; }, z.core.$strict>; after: z.ZodObject<{ set: z.ZodString; label: z.ZodOptional<z.ZodString>; revision: z.ZodNullable<z.ZodString>; dirty: z.ZodNullable<z.ZodBoolean>; }, z.core.$strict>; open: z.ZodArray<z.ZodObject<{ item: z.ZodString; kind: z.ZodEnum<{ changed: 'changed'; "insufficient-evidence": 'insufficient-evidence'; "incomplete-check": 'incomplete-check'; }>; ids: z.ZodArray<z.ZodString>; cause: z.ZodOptional<z.ZodObject<{ channel: z.ZodEnum<{ dom: 'dom'; a11y: 'a11y'; layout: 'layout'; styles: 'styles'; state: 'state'; events: 'events'; }>; target: z.ZodOptional<z.ZodString>; property: z.ZodOptional<z.ZodString>; left: z.ZodOptional<z.ZodUnknown>; right: z.ZodOptional<z.ZodUnknown>; }, z.core.$strict>>; check: z.ZodOptional<z.ZodString>; limitation: z.ZodOptional<z.ZodString>; question: z.ZodString; options: z.ZodTuple<[z.ZodLiteral<'accept'>, z.ZodLiteral<'reject'>], null>; captures: z.ZodArray<z.ZodObject<{ key: z.ZodString; before: z.ZodOptional<z.ZodString>; after: z.ZodString; }, z.core.$strict>>; decisions: z.ZodArray<z.ZodObject<{ decision: z.ZodString; reason: z.ZodString; }, z.core.$strict>>; note: z.ZodOptional<z.ZodString>; }, z.core.$strict>>; blocking: z.ZodArray<z.ZodObject<{ kind: z.ZodEnum<{ rejected: 'rejected'; unavailable: 'unavailable'; "axe-failed": 'axe-failed'; }>; ids: z.ZodArray<z.ZodString>; item: z.ZodOptional<z.ZodString>; reason: z.ZodOptional<z.ZodString>; violations: z.ZodOptional<z.ZodArray<z.ZodString>>; }, z.core.$strict>>; settled: z.ZodObject<{ unchanged: z.ZodNumber; kept: z.ZodNumber; answered: z.ZodNumber; }, z.core.$strict>; page: z.ZodString; }, z.core.$strict>;
export const runRequestSchema: z.ZodObject<{ screenshot: z.ZodOptional<z.ZodString>; id: z.ZodString; context: z.ZodOptional<z.ZodObject<{ viewport: z.ZodOptional<z.ZodObject<{ width: z.ZodNumber; height: z.ZodNumber; }, z.core.$strict>>; container: z.ZodOptional<z.ZodOptional<z.ZodObject<{ width: z.ZodNumber; height: z.ZodOptional<z.ZodNumber>; }, z.core.$strict>>>; theme: z.ZodOptional<z.ZodEnum<{ light: 'light'; dark: 'dark'; "high-contrast": 'high-contrast'; }>>; pointer: z.ZodOptional<z.ZodOptional<z.ZodEnum<{ coarse: 'coarse'; fine: 'fine'; }>>>; reducedMotion: z.ZodOptional<z.ZodEnum<{ "no-preference": 'no-preference'; reduce: 'reduce'; }>>; motion: z.ZodOptional<z.ZodEnum<{ natural: 'natural'; settled: 'settled'; }>>; themeMedia: z.ZodOptional<z.ZodOptional<z.ZodLiteral<'browser-default'>>>; locale: z.ZodOptional<z.ZodString>; }, z.core.$strict>>; timeoutMs: z.ZodOptional<z.ZodNumber>; capture: z.ZodOptional<z.ZodEnum<{ failed: 'failed'; none: 'none'; all: 'all'; }>>; }, z.core.$strict>;
export const storyRunSchema: z.ZodObject<{ id: z.ZodString; outcome: z.ZodObject<{ status: z.ZodEnum<{ passed: 'passed'; failed: 'failed'; skipped: 'skipped'; excluded: 'excluded'; }>; play: z.ZodEnum<{ none: 'none'; ran: 'ran'; }>; failures: z.ZodArray<z.ZodObject<{ category: z.ZodEnum<{ render: 'render'; play: 'play'; error: 'error'; a11y: 'a11y'; "settled-a11y": 'settled-a11y'; }>; message: z.ZodString; }, z.core.$strict>>; a11y: z.ZodObject<{ status: z.ZodEnum<{ passed: 'passed'; warning: 'warning'; failed: 'failed'; "not-run": 'not-run'; }>; policy: z.ZodEnum<{ error: 'error'; todo: 'todo'; off: 'off'; disabled: 'disabled'; manual: 'manual'; }>; reason: z.ZodOptional<z.ZodString>; violations: z.ZodArray<z.ZodObject<{ id: z.ZodString; impact: z.ZodNullable<z.ZodString>; help: z.ZodString; targets: z.ZodArray<z.ZodString>; details: z.ZodArray<z.ZodString>; }, z.core.$strict>>; incomplete: z.ZodNumber; incompleteChecks: z.ZodArray<z.ZodObject<{ id: z.ZodString; impact: z.ZodNullable<z.ZodString>; help: z.ZodString; targets: z.ZodArray<z.ZodString>; details: z.ZodArray<z.ZodString>; }, z.core.$strict>>; exceptions: z.ZodArray<z.ZodObject<{ rule: z.ZodString; target: z.ZodString; reason: z.ZodString; matched: z.ZodArray<z.ZodString>; }, z.core.$strict>>; engine: z.ZodOptional<z.ZodString>; }, z.core.$strict>; settled: z.ZodOptional<z.ZodObject<{ status: z.ZodEnum<{ passed: 'passed'; warning: 'warning'; failed: 'failed'; "not-run": 'not-run'; }>; policy: z.ZodEnum<{ error: 'error'; todo: 'todo'; off: 'off'; disabled: 'disabled'; manual: 'manual'; }>; reason: z.ZodOptional<z.ZodString>; violations: z.ZodArray<z.ZodObject<{ id: z.ZodString; impact: z.ZodNullable<z.ZodString>; help: z.ZodString; targets: z.ZodArray<z.ZodString>; details: z.ZodArray<z.ZodString>; }, z.core.$strict>>; incomplete: z.ZodNumber; incompleteChecks: z.ZodArray<z.ZodObject<{ id: z.ZodString; impact: z.ZodNullable<z.ZodString>; help: z.ZodString; targets: z.ZodArray<z.ZodString>; details: z.ZodArray<z.ZodString>; }, z.core.$strict>>; exceptions: z.ZodArray<z.ZodObject<{ rule: z.ZodString; target: z.ZodString; reason: z.ZodString; matched: z.ZodArray<z.ZodString>; }, z.core.$strict>>; engine: z.ZodOptional<z.ZodString>; }, z.core.$strict>>; }, z.core.$strict>; observation: z.ZodNullable<z.ZodObject<{ manifest: z.ZodObject<{ captureVersion: z.ZodString; normalizationVersion: z.ZodString; specimenId: z.ZodString; capturedUtc: z.ZodString; bench: z.ZodObject<{ name: z.ZodString; version: z.ZodString; plugins: z.ZodArray<z.ZodObject<{ id: z.ZodString; version: z.ZodNullable<z.ZodString>; }, z.core.$strict>>; }, z.core.$strict>; driver: z.ZodObject<{ name: z.ZodLiteral<'host'>; emulates: z.ZodArray<z.ZodString>; }, z.core.$strict>; checkpoint: z.ZodObject<{ name: z.ZodString; actionMode: z.ZodEnum<{ play: 'play'; none: 'none'; "real-input": 'real-input'; }>; ready: z.ZodObject<{ steps: z.ZodArray<z.ZodString>; outcome: z.ZodEnum<{ ready: 'ready'; "elements-undefined": 'elements-undefined'; }>; deadlineMs: z.ZodNumber; }, z.core.$strict>; baseline: z.ZodObject<{ clock: z.ZodUnion<readonly [z.ZodLiteral<'real'>, z.ZodObject<{ pinned: z.ZodString; }, z.core.$strict>]>; random: z.ZodObject<{ source: z.ZodLiteral<'seeded'>; seed: z.ZodNumber; }, z.core.$strict>; storage: z.ZodLiteral<'empty'>; }, z.core.$strict>; }, z.core.$strict>; source: z.ZodObject<{ revision: z.ZodNullable<z.ZodString>; digest: z.ZodString; dirty: z.ZodNullable<z.ZodBoolean>; }, z.core.$strict>; dependencies: z.ZodString; browser: z.ZodObject<{ name: z.ZodString; version: z.ZodString; platform: z.ZodString; build: z.ZodNullable<z.ZodString>; }, z.core.$strict>; job: z.ZodOptional<z.ZodObject<{ name: z.ZodString; step: z.ZodNumber; description: z.ZodString; }, z.core.$strict>>; set: z.ZodOptional<z.ZodString>; context: z.ZodObject<{ viewport: z.ZodObject<{ width: z.ZodNumber; height: z.ZodNumber; }, z.core.$strict>; container: z.ZodOptional<z.ZodObject<{ width: z.ZodNumber; height: z.ZodOptional<z.ZodNumber>; }, z.core.$strict>>; theme: z.ZodEnum<{ light: 'light'; dark: 'dark'; "high-contrast": 'high-contrast'; }>; locale: z.ZodString; pointer: z.ZodOptional<z.ZodEnum<{ coarse: 'coarse'; fine: 'fine'; }>>; reducedMotion: z.ZodEnum<{ "no-preference": 'no-preference'; reduce: 'reduce'; }>; motion: z.ZodEnum<{ natural: 'natural'; settled: 'settled'; }>; themeMedia: z.ZodOptional<z.ZodLiteral<'browser-default'>>; pixelRatio: z.ZodNumber; observed: z.ZodObject<{ width: z.ZodNumber; height: z.ZodNumber; media: z.ZodBoolean; colorScheme: z.ZodEnum<{ light: 'light'; dark: 'dark'; }>; contrast: z.ZodEnum<{ more: 'more'; less: 'less'; custom: 'custom'; "no-preference": 'no-preference'; }>; reducedMotion: z.ZodEnum<{ "no-preference": 'no-preference'; reduce: 'reduce'; }>; language: z.ZodString; devicePixelRatio: z.ZodNumber; }, z.core.$strict>; resources: z.ZodObject<{ fonts: z.ZodArray<z.ZodObject<{ family: z.ZodString; weight: z.ZodString; style: z.ZodString; status: z.ZodString; }, z.core.$strict>>; remote: z.ZodArray<z.ZodObject<{ url: z.ZodString; status: z.ZodNumber; }, z.core.$strict>>; }, z.core.$strict>; }, z.core.$strict>; }, z.core.$strict>; channels: z.ZodObject<{ dom: z.ZodObject<{ raw: z.ZodString; normalized: z.ZodString; }, z.core.$strict>; a11y: z.ZodObject<{ snapshot: z.ZodString; axe: z.ZodUnion<readonly [z.ZodLiteral<'not-run'>, z.ZodObject<{ status: z.ZodEnum<{ passed: 'passed'; warning: 'warning'; failed: 'failed'; "not-run": 'not-run'; }>; policy: z.ZodEnum<{ error: 'error'; todo: 'todo'; off: 'off'; disabled: 'disabled'; manual: 'manual'; }>; reason: z.ZodOptional<z.ZodString>; violations: z.ZodArray<z.ZodObject<{ id: z.ZodString; impact: z.ZodNullable<z.ZodString>; help: z.ZodString; targets: z.ZodArray<z.ZodString>; details: z.ZodArray<z.ZodString>; }, z.core.$strict>>; incomplete: z.ZodNumber; incompleteChecks: z.ZodArray<z.ZodObject<{ id: z.ZodString; impact: z.ZodNullable<z.ZodString>; help: z.ZodString; targets: z.ZodArray<z.ZodString>; details: z.ZodArray<z.ZodString>; }, z.core.$strict>>; exceptions: z.ZodArray<z.ZodObject<{ rule: z.ZodString; target: z.ZodString; reason: z.ZodString; matched: z.ZodArray<z.ZodString>; }, z.core.$strict>>; engine: z.ZodOptional<z.ZodString>; }, z.core.$strict>]>; }, z.core.$strict>; events: z.ZodObject<{ declared: z.ZodArray<z.ZodObject<{ type: z.ZodString; target: z.ZodOptional<z.ZodString>; }, z.core.$strict>>; history: z.ZodArray<z.ZodObject<{ type: z.ZodString; target: z.ZodNullable<z.ZodString>; step: z.ZodNullable<z.ZodString>; composed: z.ZodBoolean; bubbles: z.ZodBoolean; trusted: z.ZodBoolean; detail: z.ZodUnknown; }, z.core.$strict>>; }, z.core.$strict>; evidence: z.ZodObject<{ expectations: z.ZodArray<z.ZodObject<{ id: z.ZodString; kind: z.ZodEnum<{ play: 'play'; a11y: 'a11y'; layout: 'layout'; state: 'state'; event: 'event'; form: 'form'; validity: 'validity'; focus: 'focus'; }>; target: z.ZodNullable<z.ZodString>; event: z.ZodOptional<z.ZodString>; absent: z.ZodOptional<z.ZodBoolean>; detail: z.ZodOptional<z.ZodUnknown>; }, z.core.$strict>>; claims: z.ZodArray<z.ZodObject<{ target: z.ZodString; ref: z.ZodNullable<z.ZodString>; obligation: z.ZodString; checkpoint: z.ZodString; expectations: z.ZodArray<z.ZodString>; source: z.ZodEnum<{ play: 'play'; declared: 'declared'; }>; checked: z.ZodOptional<z.ZodBoolean>; }, z.core.$strict>>; commands: z.ZodArray<z.ZodString>; formData: z.ZodArray<z.ZodString>; validity: z.ZodArray<z.ZodString>; attributesSet: z.ZodArray<z.ZodString>; state: z.ZodOptional<z.ZodArray<z.ZodDiscriminatedUnion<[z.ZodObject<{ kind: z.ZodEnum<{ person: 'person'; script: 'script'; }>; tag: z.ZodString; element: z.ZodNumber; property: z.ZodString; before: z.ZodUnknown; after: z.ZodUnknown; assigned: z.ZodOptional<z.ZodUnknown>; siblings: z.ZodOptional<z.ZodRecord<z.ZodString, z.ZodObject<{ before: z.ZodUnknown; after: z.ZodUnknown; }, z.core.$strict>>>; events: z.ZodArray<z.ZodObject<{ type: z.ZodString; detail: z.ZodUnknown; }, z.core.$strict>>; form: z.ZodOptional<z.ZodObject<{ before: z.ZodArray<z.ZodUnknown>; after: z.ZodArray<z.ZodUnknown>; }, z.core.$strict>>; }, z.core.$strict>, z.ZodObject<{ kind: z.ZodLiteral<'claim'>; tag: z.ZodString; element: z.ZodNumber; property: z.ZodString; checked: z.ZodBoolean; }, z.core.$strict>], 'kind'>>>; }, z.core.$strict>; elements: z.ZodArray<z.ZodObject<{ ref: z.ZodString; tag: z.ZodString; attributes: z.ZodRecord<z.ZodString, z.ZodString>; box: z.ZodObject<{ x: z.ZodNumber; y: z.ZodNumber; width: z.ZodNumber; height: z.ZodNumber; }, z.core.$strict>; scroll: z.ZodObject<{ width: z.ZodNumber; height: z.ZodNumber; clientWidth: z.ZodNumber; clientHeight: z.ZodNumber; }, z.core.$strict>; styles: z.ZodRecord<z.ZodString, z.ZodString>; state: z.ZodRecord<z.ZodString, z.ZodUnion<readonly [z.ZodString, z.ZodNumber, z.ZodBoolean, z.ZodNull]>>; accessibility: z.ZodOptional<z.ZodObject<{ role: z.ZodString; name: z.ZodString; states: z.ZodOptional<z.ZodObject<{ checked: z.ZodOptional<z.ZodUnion<readonly [z.ZodBoolean, z.ZodLiteral<'mixed'>]>>; pressed: z.ZodOptional<z.ZodUnion<readonly [z.ZodBoolean, z.ZodLiteral<'mixed'>]>>; selected: z.ZodOptional<z.ZodBoolean>; expanded: z.ZodOptional<z.ZodBoolean>; disabled: z.ZodOptional<z.ZodBoolean>; invalid: z.ZodOptional<z.ZodUnion<readonly [z.ZodBoolean, z.ZodLiteral<'grammar'>, z.ZodLiteral<'spelling'>]>>; readonly: z.ZodOptional<z.ZodBoolean>; required: z.ZodOptional<z.ZodBoolean>; level: z.ZodOptional<z.ZodNumber>; }, z.core.$strict>>; }, z.core.$strict>>; }, z.core.$strict>>; console: z.ZodObject<{ errors: z.ZodArray<z.ZodString>; warnings: z.ZodArray<z.ZodString>; }, z.core.$strict>; visual: z.ZodObject<{ path: z.ZodNullable<z.ZodString>; }, z.core.$strict>; }, z.core.$strict>; completeness: z.ZodObject<{ dom: z.ZodObject<{ status: z.ZodEnum<{ complete: 'complete'; partial: 'partial'; unsupported: 'unsupported'; "not-requested": 'not-requested'; }>; scope: z.ZodString; reasons: z.ZodArray<z.ZodString>; }, z.core.$strict>; a11y: z.ZodObject<{ status: z.ZodEnum<{ complete: 'complete'; partial: 'partial'; unsupported: 'unsupported'; "not-requested": 'not-requested'; }>; scope: z.ZodString; reasons: z.ZodArray<z.ZodString>; }, z.core.$strict>; layout: z.ZodObject<{ status: z.ZodEnum<{ complete: 'complete'; partial: 'partial'; unsupported: 'unsupported'; "not-requested": 'not-requested'; }>; scope: z.ZodString; reasons: z.ZodArray<z.ZodString>; }, z.core.$strict>; styles: z.ZodObject<{ status: z.ZodEnum<{ complete: 'complete'; partial: 'partial'; unsupported: 'unsupported'; "not-requested": 'not-requested'; }>; scope: z.ZodString; reasons: z.ZodArray<z.ZodString>; }, z.core.$strict>; tokens: z.ZodObject<{ status: z.ZodEnum<{ complete: 'complete'; partial: 'partial'; unsupported: 'unsupported'; "not-requested": 'not-requested'; }>; scope: z.ZodString; reasons: z.ZodArray<z.ZodString>; }, z.core.$strict>; events: z.ZodObject<{ status: z.ZodEnum<{ complete: 'complete'; partial: 'partial'; unsupported: 'unsupported'; "not-requested": 'not-requested'; }>; scope: z.ZodString; reasons: z.ZodArray<z.ZodString>; }, z.core.$strict>; visual: z.ZodObject<{ status: z.ZodEnum<{ complete: 'complete'; partial: 'partial'; unsupported: 'unsupported'; "not-requested": 'not-requested'; }>; scope: z.ZodString; reasons: z.ZodArray<z.ZodString>; }, z.core.$strict>; }, z.core.$strict>; }, z.core.$strict>>; }, z.core.$strict>;
export const strippedItemSchema: z.ZodObject<{ kind: z.ZodEnum<{ script: 'script'; handler: 'handler'; "bound-data": 'bound-data'; "unmanifested-element": 'unmanifested-element'; }>; count: z.ZodNumber; detail: z.ZodOptional<z.ZodString>; }, z.core.$strict>;
export const suggestRequestSchema: z.ZodObject<{ component: z.ZodOptional<z.ZodString>; pattern: z.ZodOptional<z.ZodString>; gaps: z.ZodOptional<z.ZodArray<z.ZodString>>; timeoutMs: z.ZodOptional<z.ZodNumber>; workers: z.ZodOptional<z.ZodNumber>; }, z.core.$strict>;
export const suggestRunSchema: z.ZodObject<{ component: z.ZodOptional<z.ZodString>; status: z.ZodLiteral<'unverified'>; file: z.ZodString; source: z.ZodString; entries: z.ZodArray<z.ZodObject<{ id: z.ZodString; title: z.ZodString; module: z.ZodString; exportName: z.ZodString; component: z.ZodOptional<z.ZodString>; patternSetup: z.ZodOptional<z.ZodObject<{ library: z.ZodOptional<z.ZodString>; pattern: z.ZodString; setup: z.ZodString; }, z.core.$strict>>; }, z.core.$strict>>; suggestions: z.ZodArray<z.ZodObject<{ obligation: z.ZodString; exportName: z.ZodString; note: z.ZodOptional<z.ZodString>; placeholder: z.ZodOptional<z.ZodBoolean>; }, z.core.$strict>>; skipped: z.ZodArray<z.ZodObject<{ obligation: z.ZodString; reason: z.ZodString; }, z.core.$strict>>; elapsedMs: z.ZodNumber; }, z.core.$strict>;
export const suiteRequestSchema: z.ZodObject<{ filter: z.ZodOptional<z.ZodObject<{ ids: z.ZodOptional<z.ZodArray<z.ZodString>>; file: z.ZodOptional<z.ZodString>; tags: z.ZodOptional<z.ZodArray<z.ZodString>>; match: z.ZodOptional<z.ZodString>; kind: z.ZodOptional<z.ZodArray<z.ZodEnum<{ story: 'story'; gate: 'gate'; native: 'native'; }>>>; pattern: z.ZodOptional<z.ZodString>; }, z.core.$strict>>; context: z.ZodOptional<z.ZodObject<{ viewport: z.ZodOptional<z.ZodObject<{ width: z.ZodNumber; height: z.ZodNumber; }, z.core.$strict>>; container: z.ZodOptional<z.ZodOptional<z.ZodObject<{ width: z.ZodNumber; height: z.ZodOptional<z.ZodNumber>; }, z.core.$strict>>>; theme: z.ZodOptional<z.ZodEnum<{ light: 'light'; dark: 'dark'; "high-contrast": 'high-contrast'; }>>; pointer: z.ZodOptional<z.ZodOptional<z.ZodEnum<{ coarse: 'coarse'; fine: 'fine'; }>>>; reducedMotion: z.ZodOptional<z.ZodEnum<{ "no-preference": 'no-preference'; reduce: 'reduce'; }>>; motion: z.ZodOptional<z.ZodEnum<{ natural: 'natural'; settled: 'settled'; }>>; themeMedia: z.ZodOptional<z.ZodOptional<z.ZodLiteral<'browser-default'>>>; locale: z.ZodOptional<z.ZodString>; }, z.core.$strict>>; timeoutMs: z.ZodOptional<z.ZodNumber>; workers: z.ZodOptional<z.ZodNumber>; retry: z.ZodOptional<z.ZodBoolean>; flakeCap: z.ZodOptional<z.ZodNumber>; capture: z.ZodOptional<z.ZodEnum<{ failed: 'failed'; none: 'none'; all: 'all'; }>>; }, z.core.$strict>;
export const suiteRunSchema: z.ZodObject<{ outcome: z.ZodEnum<{ passed: 'passed'; failed: 'failed'; "passed-with-flake": 'passed-with-flake'; "failed-after-retry": 'failed-after-retry'; }>; counts: z.ZodObject<{ total: z.ZodNumber; passed: z.ZodNumber; failed: z.ZodNumber; flaky: z.ZodNumber; skipped: z.ZodNumber; excluded: z.ZodNumber; outOfContext: z.ZodNumber; }, z.core.$strict>; retry: z.ZodObject<{ ran: z.ZodBoolean; reason: z.ZodOptional<z.ZodString>; }, z.core.$strict>; stories: z.ZodArray<z.ZodObject<{ id: z.ZodString; file: z.ZodString; title: z.ZodString; name: z.ZodString; flakeId: z.ZodString; status: z.ZodEnum<{ passed: 'passed'; failed: 'failed'; "out-of-context": 'out-of-context'; skipped: 'skipped'; excluded: 'excluded'; flaky: 'flaky'; }>; attempts: z.ZodArray<z.ZodUnion<readonly [z.ZodObject<{ status: z.ZodEnum<{ passed: 'passed'; failed: 'failed'; skipped: 'skipped'; excluded: 'excluded'; }>; play: z.ZodEnum<{ none: 'none'; ran: 'ran'; }>; failures: z.ZodArray<z.ZodObject<{ category: z.ZodEnum<{ render: 'render'; play: 'play'; error: 'error'; a11y: 'a11y'; "settled-a11y": 'settled-a11y'; }>; message: z.ZodString; }, z.core.$strict>>; a11y: z.ZodObject<{ status: z.ZodEnum<{ passed: 'passed'; warning: 'warning'; failed: 'failed'; "not-run": 'not-run'; }>; policy: z.ZodEnum<{ error: 'error'; todo: 'todo'; off: 'off'; disabled: 'disabled'; manual: 'manual'; }>; reason: z.ZodOptional<z.ZodString>; violations: z.ZodArray<z.ZodObject<{ id: z.ZodString; impact: z.ZodNullable<z.ZodString>; help: z.ZodString; targets: z.ZodArray<z.ZodString>; details: z.ZodArray<z.ZodString>; }, z.core.$strict>>; incomplete: z.ZodNumber; incompleteChecks: z.ZodArray<z.ZodObject<{ id: z.ZodString; impact: z.ZodNullable<z.ZodString>; help: z.ZodString; targets: z.ZodArray<z.ZodString>; details: z.ZodArray<z.ZodString>; }, z.core.$strict>>; exceptions: z.ZodArray<z.ZodObject<{ rule: z.ZodString; target: z.ZodString; reason: z.ZodString; matched: z.ZodArray<z.ZodString>; }, z.core.$strict>>; engine: z.ZodOptional<z.ZodString>; }, z.core.$strict>; settled: z.ZodOptional<z.ZodObject<{ status: z.ZodEnum<{ passed: 'passed'; warning: 'warning'; failed: 'failed'; "not-run": 'not-run'; }>; policy: z.ZodEnum<{ error: 'error'; todo: 'todo'; off: 'off'; disabled: 'disabled'; manual: 'manual'; }>; reason: z.ZodOptional<z.ZodString>; violations: z.ZodArray<z.ZodObject<{ id: z.ZodString; impact: z.ZodNullable<z.ZodString>; help: z.ZodString; targets: z.ZodArray<z.ZodString>; details: z.ZodArray<z.ZodString>; }, z.core.$strict>>; incomplete: z.ZodNumber; incompleteChecks: z.ZodArray<z.ZodObject<{ id: z.ZodString; impact: z.ZodNullable<z.ZodString>; help: z.ZodString; targets: z.ZodArray<z.ZodString>; details: z.ZodArray<z.ZodString>; }, z.core.$strict>>; exceptions: z.ZodArray<z.ZodObject<{ rule: z.ZodString; target: z.ZodString; reason: z.ZodString; matched: z.ZodArray<z.ZodString>; }, z.core.$strict>>; engine: z.ZodOptional<z.ZodString>; }, z.core.$strict>>; }, z.core.$strict>, z.ZodObject<{ status: z.ZodEnum<{ passed: 'passed'; failed: 'failed'; "out-of-context": 'out-of-context'; }>; reason: z.ZodOptional<z.ZodString>; failures: z.ZodArray<z.ZodObject<{ stepId: z.ZodString; kind: z.ZodEnum<{ render: 'render'; a11y: 'a11y'; layout: 'layout'; event: 'event'; form: 'form'; validity: 'validity'; focus: 'focus'; target: 'target'; action: 'action'; }>; code: z.ZodOptional<z.ZodEnum<{ TARGET_NOT_FOUND: 'TARGET_NOT_FOUND'; TARGET_AMBIGUOUS: 'TARGET_AMBIGUOUS'; }>>; message: z.ZodString; }, z.core.$strict>>; }, z.core.$strict>]>>; observation: z.ZodNullable<z.ZodObject<{ manifest: z.ZodObject<{ captureVersion: z.ZodString; normalizationVersion: z.ZodString; specimenId: z.ZodString; capturedUtc: z.ZodString; bench: z.ZodObject<{ name: z.ZodString; version: z.ZodString; plugins: z.ZodArray<z.ZodObject<{ id: z.ZodString; version: z.ZodNullable<z.ZodString>; }, z.core.$strict>>; }, z.core.$strict>; driver: z.ZodObject<{ name: z.ZodLiteral<'host'>; emulates: z.ZodArray<z.ZodString>; }, z.core.$strict>; checkpoint: z.ZodObject<{ name: z.ZodString; actionMode: z.ZodEnum<{ play: 'play'; none: 'none'; "real-input": 'real-input'; }>; ready: z.ZodObject<{ steps: z.ZodArray<z.ZodString>; outcome: z.ZodEnum<{ ready: 'ready'; "elements-undefined": 'elements-undefined'; }>; deadlineMs: z.ZodNumber; }, z.core.$strict>; baseline: z.ZodObject<{ clock: z.ZodUnion<readonly [z.ZodLiteral<'real'>, z.ZodObject<{ pinned: z.ZodString; }, z.core.$strict>]>; random: z.ZodObject<{ source: z.ZodLiteral<'seeded'>; seed: z.ZodNumber; }, z.core.$strict>; storage: z.ZodLiteral<'empty'>; }, z.core.$strict>; }, z.core.$strict>; source: z.ZodObject<{ revision: z.ZodNullable<z.ZodString>; digest: z.ZodString; dirty: z.ZodNullable<z.ZodBoolean>; }, z.core.$strict>; dependencies: z.ZodString; browser: z.ZodObject<{ name: z.ZodString; version: z.ZodString; platform: z.ZodString; build: z.ZodNullable<z.ZodString>; }, z.core.$strict>; job: z.ZodOptional<z.ZodObject<{ name: z.ZodString; step: z.ZodNumber; description: z.ZodString; }, z.core.$strict>>; set: z.ZodOptional<z.ZodString>; context: z.ZodObject<{ viewport: z.ZodObject<{ width: z.ZodNumber; height: z.ZodNumber; }, z.core.$strict>; container: z.ZodOptional<z.ZodObject<{ width: z.ZodNumber; height: z.ZodOptional<z.ZodNumber>; }, z.core.$strict>>; theme: z.ZodEnum<{ light: 'light'; dark: 'dark'; "high-contrast": 'high-contrast'; }>; locale: z.ZodString; pointer: z.ZodOptional<z.ZodEnum<{ coarse: 'coarse'; fine: 'fine'; }>>; reducedMotion: z.ZodEnum<{ "no-preference": 'no-preference'; reduce: 'reduce'; }>; motion: z.ZodEnum<{ natural: 'natural'; settled: 'settled'; }>; themeMedia: z.ZodOptional<z.ZodLiteral<'browser-default'>>; pixelRatio: z.ZodNumber; observed: z.ZodObject<{ width: z.ZodNumber; height: z.ZodNumber; media: z.ZodBoolean; colorScheme: z.ZodEnum<{ light: 'light'; dark: 'dark'; }>; contrast: z.ZodEnum<{ more: 'more'; less: 'less'; custom: 'custom'; "no-preference": 'no-preference'; }>; reducedMotion: z.ZodEnum<{ "no-preference": 'no-preference'; reduce: 'reduce'; }>; language: z.ZodString; devicePixelRatio: z.ZodNumber; }, z.core.$strict>; resources: z.ZodObject<{ fonts: z.ZodArray<z.ZodObject<{ family: z.ZodString; weight: z.ZodString; style: z.ZodString; status: z.ZodString; }, z.core.$strict>>; remote: z.ZodArray<z.ZodObject<{ url: z.ZodString; status: z.ZodNumber; }, z.core.$strict>>; }, z.core.$strict>; }, z.core.$strict>; }, z.core.$strict>; channels: z.ZodObject<{ dom: z.ZodObject<{ raw: z.ZodString; normalized: z.ZodString; }, z.core.$strict>; a11y: z.ZodObject<{ snapshot: z.ZodString; axe: z.ZodUnion<readonly [z.ZodLiteral<'not-run'>, z.ZodObject<{ status: z.ZodEnum<{ passed: 'passed'; warning: 'warning'; failed: 'failed'; "not-run": 'not-run'; }>; policy: z.ZodEnum<{ error: 'error'; todo: 'todo'; off: 'off'; disabled: 'disabled'; manual: 'manual'; }>; reason: z.ZodOptional<z.ZodString>; violations: z.ZodArray<z.ZodObject<{ id: z.ZodString; impact: z.ZodNullable<z.ZodString>; help: z.ZodString; targets: z.ZodArray<z.ZodString>; details: z.ZodArray<z.ZodString>; }, z.core.$strict>>; incomplete: z.ZodNumber; incompleteChecks: z.ZodArray<z.ZodObject<{ id: z.ZodString; impact: z.ZodNullable<z.ZodString>; help: z.ZodString; targets: z.ZodArray<z.ZodString>; details: z.ZodArray<z.ZodString>; }, z.core.$strict>>; exceptions: z.ZodArray<z.ZodObject<{ rule: z.ZodString; target: z.ZodString; reason: z.ZodString; matched: z.ZodArray<z.ZodString>; }, z.core.$strict>>; engine: z.ZodOptional<z.ZodString>; }, z.core.$strict>]>; }, z.core.$strict>; events: z.ZodObject<{ declared: z.ZodArray<z.ZodObject<{ type: z.ZodString; target: z.ZodOptional<z.ZodString>; }, z.core.$strict>>; history: z.ZodArray<z.ZodObject<{ type: z.ZodString; target: z.ZodNullable<z.ZodString>; step: z.ZodNullable<z.ZodString>; composed: z.ZodBoolean; bubbles: z.ZodBoolean; trusted: z.ZodBoolean; detail: z.ZodUnknown; }, z.core.$strict>>; }, z.core.$strict>; evidence: z.ZodObject<{ expectations: z.ZodArray<z.ZodObject<{ id: z.ZodString; kind: z.ZodEnum<{ play: 'play'; a11y: 'a11y'; layout: 'layout'; state: 'state'; event: 'event'; form: 'form'; validity: 'validity'; focus: 'focus'; }>; target: z.ZodNullable<z.ZodString>; event: z.ZodOptional<z.ZodString>; absent: z.ZodOptional<z.ZodBoolean>; detail: z.ZodOptional<z.ZodUnknown>; }, z.core.$strict>>; claims: z.ZodArray<z.ZodObject<{ target: z.ZodString; ref: z.ZodNullable<z.ZodString>; obligation: z.ZodString; checkpoint: z.ZodString; expectations: z.ZodArray<z.ZodString>; source: z.ZodEnum<{ play: 'play'; declared: 'declared'; }>; checked: z.ZodOptional<z.ZodBoolean>; }, z.core.$strict>>; commands: z.ZodArray<z.ZodString>; formData: z.ZodArray<z.ZodString>; validity: z.ZodArray<z.ZodString>; attributesSet: z.ZodArray<z.ZodString>; state: z.ZodOptional<z.ZodArray<z.ZodDiscriminatedUnion<[z.ZodObject<{ kind: z.ZodEnum<{ person: 'person'; script: 'script'; }>; tag: z.ZodString; element: z.ZodNumber; property: z.ZodString; before: z.ZodUnknown; after: z.ZodUnknown; assigned: z.ZodOptional<z.ZodUnknown>; siblings: z.ZodOptional<z.ZodRecord<z.ZodString, z.ZodObject<{ before: z.ZodUnknown; after: z.ZodUnknown; }, z.core.$strict>>>; events: z.ZodArray<z.ZodObject<{ type: z.ZodString; detail: z.ZodUnknown; }, z.core.$strict>>; form: z.ZodOptional<z.ZodObject<{ before: z.ZodArray<z.ZodUnknown>; after: z.ZodArray<z.ZodUnknown>; }, z.core.$strict>>; }, z.core.$strict>, z.ZodObject<{ kind: z.ZodLiteral<'claim'>; tag: z.ZodString; element: z.ZodNumber; property: z.ZodString; checked: z.ZodBoolean; }, z.core.$strict>], 'kind'>>>; }, z.core.$strict>; elements: z.ZodArray<z.ZodObject<{ ref: z.ZodString; tag: z.ZodString; attributes: z.ZodRecord<z.ZodString, z.ZodString>; box: z.ZodObject<{ x: z.ZodNumber; y: z.ZodNumber; width: z.ZodNumber; height: z.ZodNumber; }, z.core.$strict>; scroll: z.ZodObject<{ width: z.ZodNumber; height: z.ZodNumber; clientWidth: z.ZodNumber; clientHeight: z.ZodNumber; }, z.core.$strict>; styles: z.ZodRecord<z.ZodString, z.ZodString>; state: z.ZodRecord<z.ZodString, z.ZodUnion<readonly [z.ZodString, z.ZodNumber, z.ZodBoolean, z.ZodNull]>>; accessibility: z.ZodOptional<z.ZodObject<{ role: z.ZodString; name: z.ZodString; states: z.ZodOptional<z.ZodObject<{ checked: z.ZodOptional<z.ZodUnion<readonly [z.ZodBoolean, z.ZodLiteral<'mixed'>]>>; pressed: z.ZodOptional<z.ZodUnion<readonly [z.ZodBoolean, z.ZodLiteral<'mixed'>]>>; selected: z.ZodOptional<z.ZodBoolean>; expanded: z.ZodOptional<z.ZodBoolean>; disabled: z.ZodOptional<z.ZodBoolean>; invalid: z.ZodOptional<z.ZodUnion<readonly [z.ZodBoolean, z.ZodLiteral<'grammar'>, z.ZodLiteral<'spelling'>]>>; readonly: z.ZodOptional<z.ZodBoolean>; required: z.ZodOptional<z.ZodBoolean>; level: z.ZodOptional<z.ZodNumber>; }, z.core.$strict>>; }, z.core.$strict>>; }, z.core.$strict>>; console: z.ZodObject<{ errors: z.ZodArray<z.ZodString>; warnings: z.ZodArray<z.ZodString>; }, z.core.$strict>; visual: z.ZodObject<{ path: z.ZodNullable<z.ZodString>; }, z.core.$strict>; }, z.core.$strict>; completeness: z.ZodObject<{ dom: z.ZodObject<{ status: z.ZodEnum<{ complete: 'complete'; partial: 'partial'; unsupported: 'unsupported'; "not-requested": 'not-requested'; }>; scope: z.ZodString; reasons: z.ZodArray<z.ZodString>; }, z.core.$strict>; a11y: z.ZodObject<{ status: z.ZodEnum<{ complete: 'complete'; partial: 'partial'; unsupported: 'unsupported'; "not-requested": 'not-requested'; }>; scope: z.ZodString; reasons: z.ZodArray<z.ZodString>; }, z.core.$strict>; layout: z.ZodObject<{ status: z.ZodEnum<{ complete: 'complete'; partial: 'partial'; unsupported: 'unsupported'; "not-requested": 'not-requested'; }>; scope: z.ZodString; reasons: z.ZodArray<z.ZodString>; }, z.core.$strict>; styles: z.ZodObject<{ status: z.ZodEnum<{ complete: 'complete'; partial: 'partial'; unsupported: 'unsupported'; "not-requested": 'not-requested'; }>; scope: z.ZodString; reasons: z.ZodArray<z.ZodString>; }, z.core.$strict>; tokens: z.ZodObject<{ status: z.ZodEnum<{ complete: 'complete'; partial: 'partial'; unsupported: 'unsupported'; "not-requested": 'not-requested'; }>; scope: z.ZodString; reasons: z.ZodArray<z.ZodString>; }, z.core.$strict>; events: z.ZodObject<{ status: z.ZodEnum<{ complete: 'complete'; partial: 'partial'; unsupported: 'unsupported'; "not-requested": 'not-requested'; }>; scope: z.ZodString; reasons: z.ZodArray<z.ZodString>; }, z.core.$strict>; visual: z.ZodObject<{ status: z.ZodEnum<{ complete: 'complete'; partial: 'partial'; unsupported: 'unsupported'; "not-requested": 'not-requested'; }>; scope: z.ZodString; reasons: z.ZodArray<z.ZodString>; }, z.core.$strict>; }, z.core.$strict>; }, z.core.$strict>>; }, z.core.$strict>>; workers: z.ZodNumber; elapsedMs: z.ZodNumber; sourcesChanged: z.ZodBoolean; }, z.core.$strict>;
export const targetSchema: z.ZodUnion<readonly [z.ZodObject<{ selector: z.ZodString; }, z.core.$strict>, z.ZodObject<{ role: z.ZodString; name: z.ZodOptional<z.ZodString>; }, z.core.$strict>]>;
export const themeSupportSchema: z.ZodObject<{ supported: z.ZodArray<z.ZodEnum<{ light: 'light'; dark: 'dark'; "high-contrast": 'high-contrast'; }>>; basis: z.ZodLiteral<'declared'>; reason: z.ZodOptional<z.ZodString>; }, z.core.$strict>;
export const themesRequestSchema: z.ZodObject<{ id: z.ZodOptional<z.ZodString>; filter: z.ZodOptional<z.ZodObject<{ ids: z.ZodOptional<z.ZodArray<z.ZodString>>; file: z.ZodOptional<z.ZodString>; tags: z.ZodOptional<z.ZodArray<z.ZodString>>; match: z.ZodOptional<z.ZodString>; kind: z.ZodOptional<z.ZodArray<z.ZodEnum<{ story: 'story'; gate: 'gate'; native: 'native'; }>>>; pattern: z.ZodOptional<z.ZodString>; }, z.core.$strict>>; themes: z.ZodOptional<z.ZodArray<z.ZodEnum<{ light: 'light'; dark: 'dark'; "high-contrast": 'high-contrast'; }>>>; checkpoint: z.ZodOptional<z.ZodString>; context: z.ZodOptional<z.ZodObject<{ viewport: z.ZodOptional<z.ZodObject<{ width: z.ZodNumber; height: z.ZodNumber; }, z.core.$strict>>; container: z.ZodOptional<z.ZodOptional<z.ZodObject<{ width: z.ZodNumber; height: z.ZodOptional<z.ZodNumber>; }, z.core.$strict>>>; theme: z.ZodOptional<z.ZodEnum<{ light: 'light'; dark: 'dark'; "high-contrast": 'high-contrast'; }>>; pointer: z.ZodOptional<z.ZodOptional<z.ZodEnum<{ coarse: 'coarse'; fine: 'fine'; }>>>; reducedMotion: z.ZodOptional<z.ZodEnum<{ "no-preference": 'no-preference'; reduce: 'reduce'; }>>; motion: z.ZodOptional<z.ZodEnum<{ natural: 'natural'; settled: 'settled'; }>>; themeMedia: z.ZodOptional<z.ZodOptional<z.ZodLiteral<'browser-default'>>>; locale: z.ZodOptional<z.ZodString>; }, z.core.$strict>>; threshold: z.ZodOptional<z.ZodNumber>; timeoutMs: z.ZodOptional<z.ZodNumber>; workers: z.ZodOptional<z.ZodNumber>; }, z.core.$strict>;
export const themesRunSchema: z.ZodObject<{ themes: z.ZodArray<z.ZodEnum<{ light: 'light'; dark: 'dark'; "high-contrast": 'high-contrast'; }>>; checkpoint: z.ZodString; threshold: z.ZodNumber; valid: z.ZodBoolean; reports: z.ZodArray<z.ZodObject<{ id: z.ZodString; title: z.ZodString; component: z.ZodOptional<z.ZodString>; status: z.ZodEnum<{ unavailable: 'unavailable'; declared: 'declared'; follows: 'follows'; pinned: 'pinned'; undeclared: 'undeclared'; contradicted: 'contradicted'; }>; declared: z.ZodNullable<z.ZodObject<{ supported: z.ZodArray<z.ZodEnum<{ light: 'light'; dark: 'dark'; "high-contrast": 'high-contrast'; }>>; basis: z.ZodLiteral<'declared'>; reason: z.ZodOptional<z.ZodString>; }, z.core.$strict>>; frames: z.ZodArray<z.ZodObject<{ theme: z.ZodEnum<{ light: 'light'; dark: 'dark'; "high-contrast": 'high-contrast'; }>; rendered: z.ZodNullable<z.ZodEnum<{ light: 'light'; dark: 'dark'; "high-contrast": 'high-contrast'; }>>; changed: z.ZodNullable<z.ZodNumber>; reason: z.ZodOptional<z.ZodString>; }, z.core.$strict>>; reason: z.ZodOptional<z.ZodString>; }, z.core.$strict>>; counts: z.ZodObject<{ total: z.ZodNumber; follows: z.ZodNumber; declared: z.ZodNumber; pinned: z.ZodNumber; undeclared: z.ZodNumber; contradicted: z.ZodNumber; unavailable: z.ZodNumber; }, z.core.$strict>; workers: z.ZodNumber; elapsedMs: z.ZodNumber; }, z.core.$strict>;
export const unmeasuredEntrySchema: z.ZodObject<{ area: z.ZodString; reason: z.ZodString; addToMeasure: z.ZodString; }, z.core.$strict>;
export const walkFindingSchema: z.ZodObject<{ summary: z.ZodString; evidence: z.ZodEnum<{ observed: 'observed'; hypothesis: 'hypothesis'; }>; where: z.ZodString; }, z.core.$strict>;
export const walkJournalEntrySchema: z.ZodObject<{ command: z.ZodString; recordId: z.ZodOptional<z.ZodString>; mutation: z.ZodOptional<z.ZodBoolean>; success: z.ZodBoolean; expectedRefusal: z.ZodOptional<z.ZodBoolean>; undo: z.ZodOptional<z.ZodBoolean>; readOnly: z.ZodOptional<z.ZodBoolean>; }, z.core.$strict>;
export const walkPairwiseComparisonSchema: z.ZodObject<{ baselineWalk: z.ZodString; method: z.ZodLiteral<'blind-pairwise-report'>; worse: z.ZodEnum<{ same: 'same'; baseline: 'baseline'; current: 'current'; }>; why: z.ZodString; }, z.core.$strict>;
export const walkPathMetricsSchema: z.ZodObject<{ done: z.ZodBoolean; failed: z.ZodNumber; repeats: z.ZodNumber; outside: z.ZodNumber; deviations: z.ZodNumber; }, z.core.$strict>;
export const walkUnmeasuredEntrySchema: z.ZodObject<{ area: z.ZodString; reason: z.ZodString; addToMeasure: z.ZodString; }, z.core.$strict>;
```

## `./test`

```ts
export interface Assertion<T> extends Matchers<T> {
	toHaveBeenCalledOnce(): Promise<void>;
	toSatisfy<E>(matcher: (value: E) => boolean, message?: string): Promise<void>;
	resolves: Assertion<T>;
	rejects: Assertion<T>;
	not: Assertion<T>;
}
export interface Expect extends AsymmetricMatchersContaining {
	<T>(actual: T, message?: string): Assertion<T>;
	unreachable(message?: string): Promise<never>;
	soft<T>(actual: T, message?: string): Assertion<T>;
	extend(expects: MatchersObject): void;
	assertions(expected: number): Promise<void>;
	hasAssertions(): Promise<void>;
	anything(): unknown;
	any(type: unknown): unknown;
	getState(): MatcherState;
	setState(state: Partial<MatcherState>): void;
	not: AsymmetricMatchersContaining;
}
export const expect: Expect;
export function fn<T extends Procedure = Procedure>(implementation?: T): Mock<T>;
export function spyOn<T, S extends Properties<Required<T>>>(obj: T, methodName: S, accessType: 'get'): MockInstance<() => T[S]>;
export function spyOn<T, G extends Properties<Required<T>>>(obj: T, methodName: G, accessType: 'set'): MockInstance<(arg: T[G]) => void>;
export function spyOn<T, M extends Classes<Required<T>> | keyof { [K in keyof Required<T> as Required<T>[K] extends Procedure ? K : never]: Required<T>[K]; }>(obj: T, methodName: M): Required<T>[M] extends { new (...args: infer A): infer R; } ? MockInstance<(this: R, ...args: A) => R> : T[M] extends Procedure ? MockInstance<T[M]> : never;
export const userEvent: {
	readonly setup: (options?: Options) => UserEvent;
	readonly clear: (element: Element) => Promise<void>;
	readonly click: (element: Element, options?: DirectOptions) => Promise<void>;
	readonly copy: (options?: DirectOptions) => Promise<DataTransfer | undefined>;
	readonly cut: (options?: DirectOptions) => Promise<DataTransfer | undefined>;
	readonly dblClick: (element: Element, options?: DirectOptions) => Promise<void>;
	readonly deselectOptions: (select: Element, values: HTMLElement | HTMLElement[] | string[] | string, options?: DirectOptions) => Promise<void>;
	readonly hover: (element: Element, options?: DirectOptions) => Promise<void>;
	readonly keyboard: (text: string, options?: DirectOptions) => Promise<System>;
	readonly pointer: (input: PointerInput, options?: DirectOptions) => Promise<System>;
	readonly paste: (clipboardData?: DataTransfer | string, options?: DirectOptions) => Promise<void>;
	readonly selectOptions: (select: Element, values: HTMLElement | HTMLElement[] | string[] | string, options?: DirectOptions) => Promise<void>;
	readonly tripleClick: (element: Element, options?: DirectOptions) => Promise<void>;
	readonly type: (element: Element, text: string, options?: DirectOptions & Parameters<UserEventApi['type']>[2]) => Promise<void>;
	readonly unhover: (element: Element, options?: DirectOptions) => Promise<void>;
	readonly upload: (element: HTMLElement, fileOrFiles: File | File[], options?: DirectOptions) => Promise<void>;
	readonly tab: (options?: DirectOptions & Parameters<UserEventApi['tab']>[0]) => Promise<void>;
}
export function waitFor<T>(callback: () => Promise<T> | T, options?: waitForOptions): Promise<T>;
export const within: <QueriesToBind extends Queries = typeof import("@testing-library/dom/types/queries.js"), T extends QueriesToBind = QueriesToBind>(element: HTMLElement, queriesToBind?: T) => BoundFunctions<T>;
```

## `./types`

```ts
export interface A11yExpectation {
	target: string;
	a11y: { role?: string | string[]; name?: string; nameNonEmpty?: boolean; nameContains?: string; expanded?: boolean; selected?: boolean; checked?: boolean | 'mixed'; pressed?: boolean | 'mixed'; disabled?: boolean; invalid?: boolean | 'grammar' | 'spelling'; readonly?: boolean; required?: boolean; level?: number; };
	timeoutMs?: number;
}
export interface A11yReport extends AxeOutcome {
	id: string;
	checkpoint: string;
	job?: A11yReportJob;
	failures: { category: 'render' | 'play'; message: string; }[];
}
export interface A11yReportJob {
	name: string;
	step: number;
	description?: string;
}
export interface A11yRequest {
	id?: string;
	filter?: SuiteFilter;
	set?: string;
	checkpoint?: string;
	context?: Partial<SpecimenContext>;
	timeoutMs?: number;
	workers?: number;
}
export interface A11yRun {
	reports: A11yReport[];
	counts: { total: number; passed: number; warning: number; failed: number; notRun: number; };
	workers: number;
	elapsedMs: number;
}
export interface AnswerDecisionGetResult extends AnswerDecisionRecord {
	decision: string;
}
export interface AnswerDecisionRecord {
	id: string;
	kind: 'answer';
	slug?: string;
	question?: string;
	chosen: 'accept' | 'reject';
	reason: string;
	answers: DecisionAnswerEntry[];
	provisional?: true;
	withdrawn?: true;
	withdrawnAt?: string;
	withdrawnReason?: string;
	decidedAt: string;
	decidedBy: DecisionActor;
}
export type ApprovalStatus = 'proposed' | 'approved' | 'deprecated';
export type Args = { [x: string]: any; };
export interface AxeException {
	rule: string;
	target: string;
	reason: string;
	matched: string[];
}
export interface AxeFinding {
	id: string;
	impact: string | null;
	help: string;
	targets: string[];
	details: string[];
}
export interface AxeOutcome {
	status: 'passed' | 'warning' | 'failed' | 'not-run';
	policy: 'error' | 'todo' | 'off' | 'disabled' | 'manual';
	reason?: string;
	violations: AxeFinding[];
	incomplete: number;
	incompleteChecks: AxeFinding[];
	exceptions: AxeException[];
	engine?: string;
}
export interface BaselineRequest extends ProfileRequest {
	notes?: string[];
}
export interface BenchConfig {
	specimens?: SpecimenEntry[];
	stories?: (string | StoriesSpecifier)[];
	preview?: string;
	staticDirs?: (string | { from: string; to: string; })[];
	network?: { allow?: string[]; };
	test?: { include?: string[]; exclude?: string[]; skip?: string[]; workers?: number; timeoutMs?: number; settledAccessibility?: boolean; };
	profile?: { baselines?: string; };
	coverage?: { waivers?: CoverageWaivers; };
	plugins?: string[];
	manifest?: string;
	guides?: string[];
	guideSources?: string[];
	jobSources?: string[];
	patterns?: string[];
	patternSources?: string[];
	defaults?: string;
	commandManifest?: string;
	patternBindings?: Record<string, string>;
	pack?: PackConfig;
	panel?: PanelConfig;
	contract?: { state?: { default?: 'warning' | 'error'; error?: string[]; }; };
}
export interface BenchOptions {
	root: string;
	runtimeIsolation?: 'in-process' | 'process';
	onPackProgress?: (message: string) => void;
	configFile?: string;
	executablePath?: string;
	jobSources?: JobSource[];
}
export type BlindWalkJudge = (input: BlindWalkJudgeInput) => BlindWalkJudgeResult;
export interface BlindWalkJudgeInput {
	reportA: string;
	reportB: string;
}
export interface BlindWalkJudgeResult {
	worse: 'A' | 'B' | 'same';
	why: string;
}
export interface BriefComponent {
	library?: string;
	import?: string;
	status?: 'deprecated' | 'preview';
	replacedBy?: string;
	summary?: string;
	formAssociated?: string;
	attributes?: string[];
	slots?: string[];
	events?: string[];
	commands?: string[];
	cssProperties?: string[];
	role?: string[];
	usage?: string[];
	a11y?: string[];
	example?: string;
	examples?: string[];
	themes?: string[];
	patterns?: string[];
	detail?: string;
	missing?: string[];
}
export interface BriefRequest {
	tags?: string[];
	file?: string;
	packs?: string[];
	detail?: 'brief' | 'full';
	excludeRules?: string[];
	maxBytes?: number;
}
export interface BriefResult {
	about: string;
	libraries: { library: string; title?: string; package?: string; version?: string; pack: string; }[];
	components?: Record<string, BriefComponent>;
	rules?: { id: string; text: string; for?: string[]; }[];
	catalog?: string[];
	unknown: { name: string; ambiguous?: true; nearest: string[]; }[];
	omitted: { what: string; get: string; tags?: string[]; }[];
	problems: { pack: string; code: string; message: string; }[];
}
export interface BrowserObservation {
	dom: string;
	elements: ElementObservation[];
	limitations: string[];
	events: { declared: EventDeclaration[]; history: EventRecord[]; unresolved: string[]; };
	viewport: { width: number; height: number; media: boolean; colorScheme: 'light' | 'dark'; contrast: 'more' | 'less' | 'custom' | 'no-preference'; reducedMotion: 'reduce' | 'no-preference'; language: string; devicePixelRatio: number; };
	ready: { steps: string[]; outcome: 'ready' | 'elements-undefined'; };
	plugins: { id: string; version: string | null; }[];
	resources: CaptureResources;
	evidence: EvidenceChannel;
	region?: RegionExtract;
}
export interface BrowserRuntime {
	resolve(entry: SpecimenEntry, requested: Partial<SpecimenContext>, defaults: SpecimenContext, options?: { check?: boolean; authoritative?: boolean; }): Promise<{ context: SpecimenContext; limitations: string[]; } | null>;
	cancel(): void;
	pinClock(iso: string): Promise<void>;
	advanceClock(ms: number): void;
	runJob(element: Element, entry: SpecimenEntry, context: SpecimenContext, payload: { driver: string; targets: Record<string, Target>; scenario: JobScenario; capturePlan: ResolvedJobCapture[]; bridgeToken: string; }): Promise<JobDriverResult>;
	mount(entry: SpecimenEntry, context: SpecimenContext): Promise<{ targets: Record<string, Target>; scenario: ScenarioStep[]; events: EventDeclaration[]; }>;
	checkAccessibility(): Promise<AxeOutcome>;
	installEvents(declared: EventDeclaration[]): void;
	bindEventTarget(name: string, element: Element): void;
	stepStarted(id: string | null): void;
	expect(expectation: Expectation, element?: Element, detail?: unknown): Promise<void>;
	profileMetrics(): Promise<Record<string, number | null>>;
	mountAndRun(entry: SpecimenEntry, context: SpecimenContext, options?: { settled?: boolean; }): Promise<StoryOutcome>;
	inspect(entry: SpecimenEntry, requested: Partial<SpecimenContext>, defaults: SpecimenContext, manifestSchema: ComponentSchema | null): Promise<InspectResult>;
	command(element: Element, runner: string, name: string, input: unknown): Promise<unknown>;
	capture(): BrowserObservation;
	locate(selector: string): Element[];
	normalize(html: string): Promise<string>;
	dispose(): Promise<void>;
}
export const CANONICAL_DEFAULT_PATTERNS: readonly ['alternatives-and-confidence', 'approval-request', 'batch-partial-failure', 'collection-states', 'destructive-confirm', 'error-recovery', 'evidence-and-sources', 'progress-and-plan', 'undo-offer', 'warnings-banner'];
export const CAPTURE_VERSION: '0.10';
export const CARDS_DIR: 'specimens/cards';
export const CARD_CHOSEN_VALUES: readonly ['approve', 'request-changes', 'reject', 'defer'];
export const CARD_ID_LENGTH: 12;
export const CARD_ID_PATTERN: RegExp;
export const CARD_OWNER_VALUES: readonly ['default', 'company', 'product'];
export const CARD_SCOPE_VALUES: readonly ['release', 'guidance', 'interface'];
export const CARD_SEVERITY_VALUES: readonly ['blocker', 'major', 'minor'];
export const CARD_STATUS_VALUES: readonly ['open', 'provisional', 'approved', 'changes-requested', 'rejected', 'deferred', 'withdrawn'];
export const CARD_TRIGGER_VALUES: readonly ['split-3-to-2', 'conflicts-recorded-decision', 'no-precedent', 'guidance-change', 'irreversible-or-default', 'pre-ship-release', 'keep-waiver'];
export type CalibrationVerdict = 'accept' | 'reject';
export type CanonicalDefaultPatternId = 'alternatives-and-confidence' | 'approval-request' | 'batch-partial-failure' | 'collection-states' | 'destructive-confirm' | 'error-recovery' | 'evidence-and-sources' | 'progress-and-plan' | 'undo-offer' | 'warnings-banner';
export interface CaptureCheckpoint {
	name: string;
	actionMode: 'play' | 'none' | 'real-input';
	ready: { steps: string[]; outcome: 'ready' | 'elements-undefined'; } & { deadlineMs: number; };
	baseline: { clock: 'real' | { pinned: string; }; random: { source: 'seeded'; seed: number; }; storage: 'empty'; };
}
export type CaptureEntryKind = 'component' | 'story' | 'job' | 'gate';
export interface CaptureFilter extends Omit<SuiteFilter, 'kind' | 'pattern'> {
	kind?: CaptureEntryKind[];
}
export interface CaptureManifest {
	captureVersion: string;
	normalizationVersion: string;
	specimenId: string;
	capturedUtc: string;
	bench: { name: string; version: string; plugins: BrowserObservation['plugins']; };
	driver: { name: 'host'; emulates: string[]; };
	checkpoint: CaptureCheckpoint;
	source: { revision: string | null; digest: string; dirty: boolean | null; };
	dependencies: string;
	browser: { name: string; version: string; platform: string; build: string | null; };
	context: RecordedContext;
	job?: CaptureManifestJob;
	set?: string;
}
export interface CaptureManifestJob {
	name: string;
	step: number;
	description: string;
}
export interface CaptureRef {
	set: string;
	id: string;
}
export interface CaptureRequest {
	id: string;
	context?: Partial<SpecimenContext>;
	checkpoint?: string;
	set?: string;
	screenshot?: string;
	timeoutMs?: number;
}
export interface CaptureResources {
	fonts: { family: string; weight: string; style: string; status: string; }[];
	remote: { url: string; status: number; }[];
}
export interface CaptureSetEntry {
	key: string;
	id: string;
	status: 'captured' | 'unavailable';
	hash: string | null;
	reason?: string;
	checkpoint?: string;
	step?: number;
	job?: string;
	axe: CaptureSetEntryAxe | null;
	observation: string | null;
	screenshot: string | null;
}
export interface CaptureSetEntryAxe {
	status: 'passed' | 'warning' | 'failed' | 'not-run';
	violations: string[];
	incomplete: number;
	incompleteChecks: { id: string; help: string; targets: string[]; }[];
}
export interface CaptureSetManifest {
	version: 1;
	set: string;
	kind: 'job' | 'capture' | 'compare';
	createdUtc: string;
	context: SpecimenContext;
	checkpoint: { name: string; actionMode: CaptureCheckpoint['actionMode']; baseline: CaptureCheckpoint['baseline']; };
	browser: { name: string; version: string; } | null;
	captureVersion: string;
	normalizationVersion: string;
	axe: boolean;
	revision: string | null;
	dirty: boolean | null;
	revisions: CaptureSetRevision[];
	captures: Record<string, CaptureSetEntry>;
}
export interface CaptureSetRequest {
	ids?: string[];
	filter?: CaptureFilter;
	context?: Partial<SpecimenContext>;
	checkpoint?: string;
	label?: string;
	axe?: boolean;
	timeoutMs?: number;
	workers?: number;
}
export interface CaptureSetRevision {
	revision: string | null;
	dirty: boolean | null;
	capturedUtc: string;
}
export interface CaptureSetRun {
	set: string;
	label: string | null;
	revision: string | null;
	dirty: boolean | null;
	counts: { captured: number; unavailable: number; axe: { passed: number; failed: number; incomplete: number; }; };
	unavailable: { id: string; reason: string; }[];
	skipped: { jobs: number; gates: number; next?: 'specimen-job-run'; gatesNext?: 'specimen-run'; reason?: string; };
}
export type CardChosen = 'reject' | 'approve' | 'request-changes' | 'defer';
export interface CardDecisionGetResult extends CardDecisionRecord {
	decision: string;
}
export interface CardDecisionRecord {
	id: string;
	kind: 'card';
	card: string;
	question: string;
	chosen: CardChosen;
	reason: string;
	refusalScope?: RefusalScope;
	regressionAccepted?: boolean;
	meantToFix?: MeantToFix;
	supersedes?: string;
	remediation?: string;
	changeSignature?: string;
	appliedPatterns?: string[];
	patternDigests?: Record<string, string>;
	decidedAt: string;
	decidedBy: DecisionActor;
}
export interface CardEffect {
	gatesBefore: { passed: number; failed: number; };
	gatesAfter: { passed: number; failed: number; };
	checksSummary?: string;
	regression: boolean;
}
export type CardOwner = 'default' | 'company' | 'product';
export type CardPatternAction = { kind: 'fork'; library: string; pattern: string; patternPath: string; source?: string; bind?: boolean; configPath?: string; } | { kind: 'merge'; library: string; pattern: string; patternPath: string; upstreamLibrary: string; upstreamPattern: string; upstreamVersion: string; upstreamDigests: Record<string, string>; upstreamPath: string; localDigest?: string; configPath?: string; stagedPattern: Record<string, unknown>; };
export interface CardRisk {
	affects: string[];
	undoable: boolean;
}
export type CardScope = 'release' | 'guidance' | 'interface';
export type CardSeverity = 'blocker' | 'major' | 'minor';
export type CardStatus = 'approved' | 'open' | 'provisional' | 'changes-requested' | 'rejected' | 'deferred' | 'withdrawn';
export type CardTrigger = 'pre-ship-release' | 'keep-waiver' | EscalationTrigger;
export interface CardUnmeasuredEntry {
	area: string;
	reason: string;
	addToMeasure: string;
}
export interface CardVisual {
	kind: 'captures' | 'transcript' | 'diff';
	before?: string;
	after?: string;
	context?: { state?: string; viewport?: string; theme?: string; modality?: 'pointer' | 'keyboard' | 'screen-reader' | 'low-vision'; };
	summary: string;
}
export interface CardWhy {
	findings: { summary: string; evidence: 'observed' | 'hypothesis'; }[];
	evidenceForBothSides?: { for: string[]; against: string[]; };
	reviewerCount: number;
	split: string;
	trigger: CardTrigger;
}
export interface ChannelDifference {
	channel: 'dom' | 'a11y' | 'layout' | 'styles' | 'state' | 'events';
	target?: string;
	property?: string;
	left: unknown;
	right: unknown;
}
export interface CheckpointsRequest {
	id: string;
	checkpoints?: string[];
	context?: Partial<SpecimenContext>;
	label?: string;
	axe?: boolean;
	timeoutMs?: number;
	pin?: JobPin;
}
export interface CheckpointsRun {
	set: string;
	label: string | null;
	id: string;
	revision: string | null;
	dirty: boolean | null;
	pinned: PinnedBaseline;
	captures: JobCaptureSummary[];
	counts: { captured: number; unavailable: number; axe: { passed: number; failed: number; incomplete: number; }; };
}
export interface ChoiceDecisionGetResult extends Omit<ChoiceDecisionRecord, 'evidence'> {
	decision: string;
	evidence: DecisionEvidenceRef & { captures: DecisionEvidenceCapture[]; };
}
export interface ChoiceDecisionRecord {
	id: string;
	kind: 'choice';
	slug: string;
	status: 'current' | 'superseded';
	question: string;
	variants: string[];
	chosen: string;
	kept: string[];
	discarded: string[];
	discardedAt?: Record<string, string>;
	reason: string;
	evidence: DecisionEvidenceRef;
	subjects: DecisionSubjects;
	answers?: DecisionAnswerEntry[];
	supersedes?: string;
	decidedAt: string;
	decidedBy: DecisionActor;
}
export interface ClaimRecord {
	target: string;
	ref: string | null;
	obligation: string;
	checkpoint: string;
	expectations: string[];
	source: 'play' | 'declared';
	checked?: boolean;
}
export interface CommandManifest {
	app?: string;
	defaultsVersion?: string;
	localLibrary?: string;
	consumer?: string;
	commands: (string | CommandManifestEntry)[];
}
export interface CommandManifestEntry {
	name: string;
	description?: string;
	mutation?: boolean;
	undoable?: boolean;
	destructive?: boolean;
	confirmPrompt?: string;
	approval?: boolean | Record<string, unknown>;
	executionTime?: 'instant' | 'fast' | 'slow' | 'long-running';
	batch?: boolean;
	returnsCollection?: boolean;
	returnsPlan?: boolean;
	returnsAlternatives?: boolean;
	returnsConfidence?: boolean;
	returnsSources?: boolean;
	returnsReasoning?: boolean;
	returnsWarnings?: boolean;
	errors?: (string | CommandManifestErrorEntry)[];
	states?: CommandManifestStateDeclaration[];
}
export interface CommandManifestErrorEntry {
	code: string;
	retryable?: boolean;
	message?: string;
}
export interface CommandManifestStateDeclaration {
	id?: string;
	trigger: string;
	pattern: string;
	setup?: string;
}
export interface CompareCapture {
	id: string;
	status: 'captured' | 'unavailable';
	axe: 'passed' | 'warning' | 'failed' | 'not-run';
	violations: string[];
	screenshot: string | null;
	reason?: string;
}
export interface CompareDifference {
	id: string;
	against: string;
	status: 'changed' | 'no-change-observed' | 'insufficient-evidence';
	channels: ('dom' | 'a11y' | 'layout' | 'styles' | 'state' | 'events')[];
}
export interface ComparePageCapture {
	id: string;
	title?: string;
	status: 'captured' | 'unavailable';
	axe: 'passed' | 'warning' | 'failed' | 'not-run';
	violations: string[];
	incompleteChecks: { id: string; help: string; targets: string[]; }[];
	screenshot: string | null;
	reason?: string;
}
export interface ComparePageData {
	version: 1;
	set: string;
	context: SpecimenContext;
	checkpoint: string;
	revision: string | null;
	dirty: boolean | null;
	captures: ComparePageCapture[];
	differences: ComparePageDifference[];
}
export interface ComparePageDifference {
	id: string;
	against: string;
	status: 'changed' | 'no-change-observed' | 'insufficient-evidence';
	channels: ('dom' | 'a11y' | 'layout' | 'styles' | 'state' | 'events')[];
	items: ChannelDifference[];
	limitations: string[];
}
export interface CompareRequest {
	ids: string[];
	context?: Partial<SpecimenContext>;
	checkpoint?: string;
	timeoutMs?: number;
	workers?: number;
}
export interface CompareRun {
	set: string;
	context: SpecimenContext;
	checkpoint: string;
	captures: CompareCapture[];
	differences: CompareDifference[];
	page: string;
}
export interface Completeness {
	status: 'complete' | 'partial' | 'unsupported' | 'not-requested';
	scope: string;
	reasons: string[];
}
export interface ContractFinding {
	code: string;
	severity: 'warning' | 'error';
	message: string;
	suggestion: string;
	component?: string;
	file?: string;
	attribute?: string;
	property?: string;
	story?: string;
}
export interface ContractRequest {
	component?: string;
	filter?: SuiteFilter;
	timeoutMs?: number;
	workers?: number;
	keepPackPass?: boolean;
}
export interface ContractRun {
	rules: string[];
	valid: boolean;
	findings: ContractFinding[];
	counts: { errors: number; warnings: number; };
	stats: { components: number; storyFiles: number; scoped: boolean; };
	cases: { total: number; passed: number; failed: { id: string; message: string; }[]; };
	workers: number;
	packPass?: { kept: boolean; reason: string; cases: number; };
	elapsedMs: number;
}
export interface CopyOrigin {
	id: string;
	checkpoint?: string;
	context?: Partial<SpecimenContext>;
	target?: PatternTarget;
}
export interface CopyRenderRequest {
	id: string;
	checkpoint?: string;
	context?: Partial<SpecimenContext>;
	target?: PatternTarget;
	extract?: RegionExtractRequest;
	remount?: string;
	isolated?: boolean;
	screenshot?: string;
}
export interface CopyRenderResult {
	ref: string | null;
	region: RegionExtract | null;
	elements: ElementObservation[];
	errors: string[];
	ready: 'ready' | 'elements-undefined' | null;
	rolesRead: boolean;
	screenshot: string | null;
}
export interface CopySourceRecord {
	pattern: string;
	name: string;
	status: 'complete' | 'draft';
	lifecycle?: PatternStatus;
	replacedBy?: string;
	editedInPlace: boolean;
	origin: CopyOrigin;
	dependencies: string[];
	tokens: string[];
	themeStylesheet?: string;
	stripped: StrippedItem[];
	setup?: string;
	contexts?: ImplementationContexts;
	revision: string;
	fingerprint: string;
	changeNote?: string;
}
export interface CoverageClaim {
	target: string;
	obligation: string;
	checkpoint: string;
	expectations: string[];
}
export type CoverageObligations = 'schema-partitions@1' | 'jobs@1';
export interface CoverageRequest {
	component?: string;
	pattern?: string;
	filter?: SuiteFilter;
	obligations?: CoverageObligations;
	captures?: string;
	timeoutMs?: number;
	workers?: number;
}
export interface CoverageRun {
	obligations: string;
	complete: boolean;
	components: ComponentCoverage[];
	counts: Record<CoverageLevel, number>;
	waived: number;
	waivers: { version: string | null; unused: CoverageWaivers['entries']; };
	invalidClaims: { specimen: string; target: string; obligation: string; reason: string; }[];
	guides?: GuideCoverage;
	patterns?: PatternCoverage;
	cases: { total: number; passed: number; failed: { id: string; message: string; }[]; skipped: number; };
	workers: number;
	elapsedMs: number;
}
export interface CoverageWaivers {
	version: string;
	entries: { component: string; obligation: string; reason: string; }[];
}
export const DEFAULT_CALIBRATION_COUNT: 5;
export const DEFAULT_PANEL_SIZE: 5;
export const DEFAULT_PATTERNS_LIBRARY: 'afd-defaults';
export const DEFAULT_PATTERNS_SEMVER: '1.0.0';
export const DEFAULT_PATTERNS_VERSION: 'afd-defaults@1.0.0';
export const DEFAULT_WALK_MAX_ACTIONS: 60;
export const DEFAULT_WALK_TIMEOUT_MS: number;
export interface DecisionActor {
	kind: DecisionActorKind;
	id?: string;
	channel?: 'review-page' | 'cli' | 'mcp-relay';
	reviewers?: string[];
	split?: string;
}
export type DecisionActorKind = 'person' | 'panel' | 'script' | 'test';
export interface DecisionAnswerCause {
	channel: 'dom' | 'a11y' | 'layout' | 'styles' | 'state' | 'events';
	target?: string;
	property?: string;
	left?: unknown;
	right?: unknown;
}
export interface DecisionAnswerEntry {
	item: string;
	kind?: 'changed' | 'insufficient-evidence' | 'incomplete-check';
	id?: string;
	ids?: string[];
	check?: string;
	cause?: DecisionAnswerCause;
	fingerprint: string;
}
export interface DecisionCheckEntry {
	decision: string;
	question: string;
	chosen: string;
	reason: string;
	supersedes?: string;
	matched: DecisionCheckMatch;
}
export interface DecisionCheckMatch {
	files?: string[];
	specimens?: string[];
	tokens?: string[];
}
export interface DecisionCheckRequest {
	files?: string[];
	specimens?: string[];
	tokens?: string[];
}
export interface DecisionCheckResult {
	decisions: DecisionCheckEntry[];
}
export interface DecisionDiscardExport {
	module: string;
	exportName: string;
}
export interface DecisionDiscardRequest {
	decision: string;
	variants: string[];
}
export interface DecisionDiscardResult {
	discarded: string[];
	kept: string[];
	exports: DecisionDiscardExport[];
	revision: string | null;
}
export interface DecisionEvidenceCapture {
	key: string;
	id: string;
	status: 'captured' | 'unavailable';
	hash: string | null;
	checkpoint?: string;
	axe: 'passed' | 'warning' | 'failed' | 'not-run';
	violations?: string[];
	screenshot: string | null;
	reason?: string;
}
export interface DecisionEvidenceManifest {
	version: 1;
	set: string;
	kind: 'job' | 'capture' | 'compare';
	context: SpecimenContext;
	checkpoint: string;
	revision: string | null;
	dirty: boolean | null;
	captures: DecisionEvidenceCapture[];
}
export interface DecisionEvidenceRef {
	set: string;
	dir: string;
}
export interface DecisionGetRequest {
	decision: string;
}
export type DecisionGetResult = ChoiceDecisionGetResult | AnswerDecisionGetResult | CardDecisionGetResult;
export interface DecisionListEntry {
	decision: string;
	question: string;
	chosen: string;
	stale: string[];
	kind?: 'answer' | 'card' | 'choice';
	card?: string;
	released?: boolean;
	release?: string;
	refusalScope?: RefusalScope;
	meantToFix?: MeantToFix;
}
export interface DecisionListRequest {
	kind?: 'answer' | 'card' | 'choice' | 'all';
	released?: boolean;
	limit?: number;
	after?: string;
}
export interface DecisionListResult {
	decisions: DecisionListEntry[];
	undecided: UndecidedComparison[];
	total?: number;
	next?: string;
}
export interface DecisionPanelProvenance {
	reviewers: string[];
	split: string;
}
export type DecisionRecord = AnswerDecisionRecord | CardDecisionRecord | ChoiceDecisionRecord;
export interface DecisionRecordMultiResult {
	decisions: DecisionRecordSingleResult[];
}
export interface DecisionRecordRequest {
	slug?: string;
	question?: string;
	set?: string;
	supersedes?: string | string[];
	items?: string[];
	card?: string;
	cards?: string[];
	chosen: string;
	reason?: string;
	subjects?: DecisionSubjects;
	refusalScope?: RefusalScope;
	regressionAccepted?: boolean;
	meantToFix?: MeantToFix;
	remediation?: string;
	provisional?: boolean;
	panel?: DecisionPanelProvenance;
	changeAuthor?: string;
}
export type DecisionRecordResult = DecisionRecordSingleResult | DecisionRecordMultiResult;
export interface DecisionRecordSingleResult {
	decision: string;
	kind: 'answer' | 'card' | 'choice';
	path: string;
	chosen: string;
	card?: string;
	kept?: string[];
	supersedes?: string;
	superseded?: string;
	answers?: DecisionAnswerEntry[];
	evidence?: DecisionEvidenceRef;
	evidenceDir?: string;
	subjects?: DecisionSubjects;
	refusalScope?: RefusalScope;
	regressionAccepted?: boolean;
	meantToFix?: MeantToFix;
	appliedPatterns?: string[];
	provisional?: true;
}
export interface DecisionRestoreRequest {
	decision: string;
	variants: string[];
}
export interface DecisionRestoreResult {
	kept: string[];
	discarded: string[];
}
export interface DecisionSubjects {
	specimens?: string[];
	files?: string[];
	tokens?: string[];
}
export type Decorator<TArgs = Args> = (story: (update?: Partial<StoryContext<TArgs>>) => unknown, context: StoryContext<TArgs>) => unknown;
export interface DesignCardListRequest {
	scope?: CardScope | 'all';
	card?: string;
	status?: 'open' | 'changes-requested' | 'deferred' | 'withdrawn' | 'all';
	severity?: CardSeverity;
	includeProvisional?: boolean;
	includeDecided?: boolean;
	limit?: number;
	after?: string;
}
export interface DesignCardListResult {
	page: string;
	cards: DesignCardSummary[];
	total: number;
	more: number;
	next?: string;
	unmeasured: CardUnmeasuredEntry[];
}
export interface DesignCardRecord {
	card: string;
	run?: string;
	scope: CardScope;
	what: string;
	owner: CardOwner;
	touches: string[];
	severity: CardSeverity;
	visual: CardVisual;
	why: CardWhy;
	effect: CardEffect;
	risk: CardRisk;
	status: CardStatus;
	changeSignature?: string;
	patternAction?: CardPatternAction;
	decision?: string;
	createdAt?: string;
}
export interface DesignCardSummary {
	card: string;
	run?: string;
	what: string;
	owner: CardOwner;
	touches: string[];
	severity: CardSeverity;
	visual: CardVisual;
	why: CardWhy;
	effect: CardEffect;
	risk: CardRisk;
	status: CardStatus;
}
export interface DesignObserveMetrics extends DesignObserveMetricsSummary {
	before?: DesignObserveMetricsSummary;
}
export interface DesignObserveMetricsSummary {
	runs: number;
	completionRate: number;
	unexpectedFailures: number;
	repeats: number;
	outsideSteps: number;
}
export interface DesignObserveRequest {
	decision: string;
	journal: string;
	beforeJournal?: string;
}
export interface DesignObserveResult {
	decision: string;
	releasedAt: string;
	meantToFix?: { job: string; target: string; };
	status: DesignObserveStatus;
	metrics: DesignObserveMetrics;
	note: string;
	unmeasured: UnmeasuredEntry[];
}
export type DesignObserveStatus = 'improved' | 'unchanged' | 'regressed' | 'insufficient-data';
export interface DesignReleaseManifest {
	version: 1;
	release: string;
	scope: CardScope | 'all';
	releasedAt: string;
	decisions: string[];
	releasedBy: { kind: 'person' | 'test'; id?: string; channel?: 'review-page' | 'cli' | 'mcp-relay'; };
}
export interface DesignReleaseRequest {
	release: string;
	decisions: string[];
	scope?: CardScope | 'all';
	releasedAt?: string;
}
export interface DesignReleaseResult {
	release: string;
	manifestPath: string;
	releasedAt: string;
	decisions: string[];
	nextSteps: string[];
	unmeasured: CardUnmeasuredEntry[];
}
export interface DesignStateEntry {
	id: string;
	command: string;
	trigger: string;
	pattern: string;
	source: DesignStateSource;
	approvalStatus: ApprovalStatus;
	setup: string;
}
export type DesignStateSource = 'default' | 'product' | 'copied' | 'replaced';
export interface DesignStatesRequest {
	commands?: string[];
	scenario?: string;
	consumer?: string;
	includeProposed?: boolean;
	limit?: number;
	after?: string;
}
export interface DesignStatesResult {
	defaultsVersion: string;
	states: DesignStateEntry[];
	next?: string;
	nextSteps: string[];
	unmeasured: UnmeasuredEntry[];
}
export interface DiffOptions {
	allowContextDifferences?: (keyof SpecimenContext)[];
	requireVisual?: boolean;
}
export interface DiffRequest extends DiffOptions {
	left: DiffSide;
	right: DiffSide;
}
export type DiffSide = Observation | CaptureRef;
export interface DiscardDecisionOptions {
	entries?: readonly SpecimenEntry[];
	modules?: Readonly<Record<string, string>>;
	revision?: string | null;
	getRevision?: () => Promise<string | null>;
}
export interface ElementAccessibilityStates {
	checked?: boolean | 'mixed';
	pressed?: boolean | 'mixed';
	selected?: boolean;
	expanded?: boolean;
	disabled?: boolean;
	invalid?: boolean | 'grammar' | 'spelling';
	readonly?: boolean;
	required?: boolean;
	level?: number;
}
export interface ElementObservation {
	ref: string;
	tag: string;
	attributes: Record<string, string>;
	box: { x: number; y: number; width: number; height: number; };
	scroll: { width: number; height: number; clientWidth: number; clientHeight: number; };
	styles: Record<string, string>;
	state: Record<string, string | number | boolean | null>;
	accessibility?: { role: string; name: string; states?: ElementAccessibilityStates; };
}
export type EscalationTrigger = 'split-3-to-2' | 'conflicts-recorded-decision' | 'no-precedent' | 'guidance-change' | 'irreversible-or-default';
export interface EventDeclaration {
	type: string;
	target?: string;
}
export interface EventExpectation {
	event: string;
	target?: string;
	since: string;
	timeoutMs?: number;
	absent?: boolean;
	id?: string;
}
export interface EventRecord {
	type: string;
	target: string | null;
	step: string | null;
	composed: boolean;
	bubbles: boolean;
	trusted: boolean;
	detail: unknown;
}
export interface EvidenceChannel {
	expectations: ExpectationRecord[];
	claims: ClaimRecord[];
	commands: string[];
	formData: string[];
	validity: string[];
	attributesSet: string[];
	state?: StateRecord[];
}
export type Expectation = EventExpectation | StateExpectation | FormExpectation | ValidityExpectation | (A11yExpectation & { id?: string; }) | (FocusExpectation & { id?: string; }) | (LayoutExpectation & { id?: string; });
export interface ExpectationRecord {
	id: string;
	kind: 'play' | 'a11y' | 'layout' | 'state' | 'event' | 'form' | 'validity' | 'focus';
	target: string | null;
	event?: string;
	absent?: boolean;
	detail?: unknown;
}
export interface FocusExpectation {
	target: string;
	focus: boolean;
	timeoutMs?: number;
}
export interface FormExpectation {
	target: string;
	form: { name: string; value: string | null; };
	timeoutMs?: number;
	id?: string;
}
export interface GateFailure {
	stepId: string;
	kind: 'render' | 'a11y' | 'layout' | 'event' | 'form' | 'validity' | 'focus' | 'target' | 'action';
	code?: 'TARGET_NOT_FOUND' | 'TARGET_AMBIGUOUS';
	message: string;
}
export interface GateOutcome {
	status: 'passed' | 'failed' | 'out-of-context';
	reason?: string;
	failures: GateFailure[];
}
export interface GateRun {
	id: string;
	outcome: GateOutcome;
	observation: Observation | null;
}
export interface GuideCoverage {
	obligations: string;
	complete: boolean;
	statements: GuideStatementCoverage[];
	counts: Record<GuideLevel, number>;
	invalidClaims: { specimen: string; target: string; obligation: string; reason: string; }[];
}
export type GuideLevel = 'verified' | 'authored';
export type GuidePatternClaim = string | { library: string; pattern: string; };
export interface GuideStatementCoverage {
	id: string;
	kind: 'a11y' | 'usage' | 'rule';
	tag?: string;
	file: string;
	level: GuideLevel;
	evidence: { specimen: string; checkpoint: string; target: string; expectations: string[]; }[];
	evidenceCount: number;
}
export interface ImplementationContexts {
	viewport?: { minWidth?: number; maxWidth?: number; minHeight?: number; maxHeight?: number; };
	themes?: ('light' | 'dark' | 'high-contrast')[];
	reason: string;
}
export type InspectRequest = {
	id: string;
	context?: Partial<SpecimenContext> | undefined;
	timeoutMs?: number | undefined;
}
export interface InspectResult {
	id: string;
	component: string | null;
	schema: ComponentSchema | null;
	args: Record<string, unknown>;
	context: SpecimenContext;
	story?: { name: string; tags: string[]; globals: Record<string, unknown>; parameters: Record<string, unknown>; play: boolean; decorators: number; render: 'story' | 'meta' | 'project' | 'default'; unsupported: string[]; projectPolicy: string | null; };
	limitations: string[];
	plugins: { id: string; runners: string[]; themes: string[]; tokens: string | null; }[];
}
export interface JobBeforeAction {
	action: SpecimenAction;
}
export interface JobCapturePoint {
	after: string;
	name: string;
	before?: JobBeforeAction[];
}
export interface JobCaptureSelection {
	step: number;
	name?: string;
	before?: JobBeforeAction[];
}
export type JobCaptureStatus = 'captured' | 'unchanged' | 'not-taken';
export interface JobCaptureSummary {
	key: string;
	name: string;
	step: number;
	status: JobCaptureStatus;
	screenshot: string | null;
	reason?: string;
}
export interface JobComponentCoverage {
	reachedBy: JobCoverageReach[];
	unreached: string[];
	reason?: string;
}
export interface JobConfig {
	scenario: string;
	target: string;
	runner?: string;
	pin?: JobPin;
	captures: JobCapturePoint[];
}
export interface JobCoverageReach {
	key: string;
	name: string;
	step: number;
}
export interface JobCreateRequest {
	id: string;
	title?: string;
	scenario: string;
	module: string;
	exportName: string;
	target: string;
	runner?: string;
	pin?: JobPin;
	captures: (number | JobCaptureSelection)[];
}
export interface JobCreateResult {
	written: string;
	entry: SpecimenEntry & { kind: 'job'; job: JobConfig; };
}
export interface JobPin {
	clock?: string;
}
export interface JobRun {
	set: string;
	label: string | null;
	id: string;
	job: string;
	scenario: string;
	status: 'passed' | 'failed';
	pinned: PinnedBaseline;
	steps: JobStepResult[];
	captures: JobCaptureSummary[];
	counts: { captured: number; unavailable: number; axe: { passed: number; failed: number; incomplete: number; }; };
}
export interface JobRunRequest {
	id: string;
	context?: Partial<SpecimenContext>;
	label?: string;
	axe?: boolean;
	timeoutMs?: number;
	pin?: JobPin;
	scenario?: JobScenario;
}
export interface JobScenario {
	job: string;
	name?: string;
	description?: string;
	fixture?: unknown;
	steps: JobScenarioStep[];
}
export interface JobScenarioStep {
	step: number;
	command: string;
	description?: string;
	input?: Record<string, unknown>;
	expect?: unknown;
	continueOnFailure?: boolean;
}
export interface JobSource {
	id: string;
	version?: string;
	supports?(scenarioPath: string, entry: SpecimenEntry): boolean;
	parseScenario(context: JobSourceContext): JobScenario | Promise<JobScenario>;
}
export interface JobSourceContext {
	root: string;
	base: string;
	entry: SpecimenEntry;
	scenarioPath: string;
	read(path: string): Promise<string>;
}
export interface JobStepCaptureSummary {
	key: string;
	name: string;
	status: JobCaptureStatus;
	reason?: string;
	actions?: number;
}
export interface JobStepResult {
	step: number;
	description?: string;
	command?: string;
	status: 'passed' | 'failed' | 'skipped';
	error?: string;
	capture?: JobStepCaptureSummary;
}
export interface LayoutExpectation {
	target: string;
	layout: { minHeight?: number; minWidth?: number; noOverflow?: boolean; noOuterMargin?: boolean; };
	timeoutMs?: number;
}
export const MAX_CALIBRATION_COUNT: 100;
export const MAX_PANEL_SIZE: 15;
export const MAX_WALK_ACTIONS: 500;
export const MODALITY_TOOL_POLICIES: {
	pointer: ModalityToolPolicy;
	keyboard: ModalityToolPolicy;
	"screen-reader": ModalityToolPolicy;
	"low-vision": ModalityToolPolicy;
}
export const MODALITY_VALUES: readonly ['pointer', 'keyboard', 'screen-reader', 'low-vision'];
export interface MatrixAxes {
	theme?: string[];
	viewport?: { width: number; height: number; }[];
	container?: { width: number; height?: number; }[];
	locale?: string[];
	reducedMotion?: ('no-preference' | 'reduce')[];
	motion?: ('natural' | 'settled')[];
}
export interface MatrixCell {
	context: Partial<SpecimenContext>;
	status: 'captured' | 'unavailable';
	reason?: string;
	diff: { status: ObservationDiff['status']; channels: string[]; differences: number; limitations: string[]; } | null;
	observation?: Observation;
}
export interface MatrixRequest {
	id: string;
	axes: MatrixAxes;
	checkpoint?: string;
	context?: Partial<SpecimenContext>;
	timeoutMs?: number;
	workers?: number;
	observations?: boolean;
}
export interface MatrixRun {
	id: string;
	checkpoint: string;
	axes: string[];
	cells: MatrixCell[];
	counts: { total: number; captured: number; unavailable: number; changed: number; unchanged: number; insufficient: number; };
	elapsedMs: number;
}
export interface MeantToFix {
	job: string;
	target: string;
}
export interface Meta<TArgs = Args> extends Annotations<TArgs> {
	title?: string;
	id?: string;
	component?: string;
	subcomponents?: Record<string, unknown>;
	includeStories?: RegExp | string[];
	excludeStories?: RegExp | string[];
}
export interface MetricSummary {
	min: number;
	median: number;
	max: number;
}
export interface MigrateRequest {
	files?: string[];
	apply?: boolean;
	helpers?: boolean;
}
export interface MigrationReport {
	mode: 'preview' | 'apply';
	files: { importPath: string; component: { status: 'present' | 'proposed' | 'manual'; tag?: string; reason: string; candidates: string[]; }; retained: string[]; imports: { source: string; names: string[]; typeOnly: boolean; native?: string; reason: string; }[]; manual: string[]; diff?: string; applied: boolean; }[];
	problems: string[];
	summary: { files: number; present: number; proposed: number; manual: number; applied: number; };
}
export type Modality = 'pointer' | 'keyboard' | 'screen-reader' | 'low-vision';
export interface ModalityToolPolicy {
	modality: Modality;
	viewport: { width: number; height: number; };
	showsScreenshot: boolean;
	allowedTools: readonly string[];
	forbiddenTools: readonly string[];
}
export interface ModalityToolbox {
	readonly modality: Modality;
	readonly allowedTools: readonly string[];
	readonly viewport: { width: number; height: number; };
	readonly showsScreenshot: boolean;
	invoke(tool: string, input?: Record<string, unknown>): Promise<unknown>;
	readonly calls: readonly { tool: string; input?: Record<string, unknown>; }[];
}
export interface MountHandle {
	element: HTMLElement;
	ready?: Promise<void>;
	dispose?: () => void | Promise<void>;
}
export const NORMALIZATION_VERSION: '0.2';
export interface NativeAccessibility {
	disabled?: { reason: string; };
	exceptions?: { rule: string; target: string; reason: string; }[];
}
export interface Note {
	id: string;
	text: string;
	subject: NoteSubject;
	pin: { x: number; y: number; };
	state: NoteState;
	orphaned: boolean;
	assignee?: string;
	resolution?: NoteResolution;
	history: NoteHistoryEntry[];
}
export type NoteAddRequest = { point: string; text: string; assignee?: string; timeoutMs?: number; } | { pointer: string; text: string; assignee?: string; timeoutMs?: number; };
export interface NoteCheckRequest {
	specimen?: string;
	timeoutMs?: number;
}
export interface NoteCheckResult {
	checked: number;
	orphaned: string[];
	weakened: string[];
	unchecked: NoteCheckUnchecked[];
	restored: string[];
}
export interface NoteCheckUnchecked {
	specimen: string;
	reason: 'render-failed' | 'specimen-missing';
	notes: string[];
}
export interface NoteEvidence {
	revision?: string;
	capture?: string;
}
export type NoteHistoryChange = 'resolved' | 'moved' | 'reopened';
export interface NoteHistoryEntry {
	change: NoteHistoryChange;
	reason: string;
	outcome?: NoteOutcome;
	evidence?: NoteEvidence;
	at?: string;
}
export interface NoteListRequest {
	specimen?: string;
	state?: NoteListState;
	assignee?: string;
	orphaned?: boolean;
	limit?: number;
	after?: string;
}
export interface NoteListResult {
	notes: Note[];
	next?: string;
}
export type NoteListState = 'all' | NoteState;
export type NoteMoveRequest = { id: string; point: string; reason?: string; timeoutMs?: number; } | { id: string; pointer: string; reason?: string; timeoutMs?: number; };
export type NoteOutcome = 'withdrawn' | 'fixed' | 'declined' | 'duplicate' | 'obsolete';
export interface NoteReopenRequest {
	id: string;
	reason?: string;
}
export interface NoteResolution {
	outcome: NoteOutcome;
	reason: string;
	evidence?: NoteEvidence;
}
export type NoteResolveRequest = { id: string; outcome: NoteOutcome; reason?: string; evidence?: NoteEvidence; } | { ids: string[]; outcome: NoteOutcome; reason?: string; evidence?: NoteEvidence; };
export interface NoteResolveResult {
	resolved: Note[];
	skipped: NoteResolveSkipped[];
}
export interface NoteResolveSkipped {
	id: string;
	code: 'NOTE_ALREADY_RESOLVED' | 'NOTE_NOT_FOUND';
	reason: string;
}
export interface NoteResult {
	note: Note;
}
export type NoteState = 'open' | 'resolved';
export interface NoteSubject {
	specimen: string;
	checkpoint?: string;
	context: Record<string, string>;
	accessible: { role?: string; name?: string; from?: string; };
	identity: { strongest: 'role-name' | 'component-position' | 'ref'; roleName?: { role: string; name: string; }; componentPosition?: { tag: string; index: number; }; ref: string; };
}
export interface Observation {
	manifest: CaptureManifest;
	channels: { dom: { raw: string; normalized: string; }; a11y: { snapshot: string; axe: 'not-run' | AxeOutcome; }; events: { declared: EventDeclaration[]; history: EventRecord[]; }; evidence: EvidenceChannel; elements: ElementObservation[]; console: { errors: string[]; warnings: string[]; }; visual: { path: string | null; }; };
	completeness: Record<'dom' | 'a11y' | 'layout' | 'styles' | 'events' | 'tokens' | 'visual', Completeness>;
}
export interface ObservationDiff {
	status: 'changed' | 'no-change-observed' | 'insufficient-evidence';
	differences: ChannelDifference[];
	limitations: string[];
}
export const PANEL_CALIBRATIONS_DIR: 'panel-calibrations';
export const PANEL_RUNS_DIR: 'panel-runs';
export interface PackBuildRequest {
	component?: string;
	timeoutMs?: number;
	workers?: number;
	index?: PackIndex;
	reusePass?: boolean;
}
export interface PackBuildRun {
	library: string;
	files: Record<string, string>;
	problems: { code: string; path: string; at?: string; message: string; }[];
	components: { tag: string; gaps: { kind: string; section?: string; name?: string; }[]; }[];
	omitted: { tag: string; field: string; reason: string; }[];
	guides: { verified: number; authored: number; invalidClaims: { specimen: string; target: string; obligation: string; reason: string; }[]; claimed: number; };
	examples: { kept: number; leftOut: { tag: string; from: string; reason: string; }[]; };
	selection: { component: string | null; complete: boolean; reason: string; };
	index?: PackIndex;
	firstPass?: { reused: boolean; reason: string; };
	cases: { total: number; passed: number; failed: { id: string; message: string; }[]; retried: string[]; unstable: string[]; skipped: number; };
	elapsedMs: number;
}
export interface PackCheckRequest extends PackRequest {
	fingerprintsOnly?: boolean;
}
export interface PackCheckRun extends PackReport {
	valid: boolean;
	changed: string[];
	added: string[];
	removed: string[];
}
export interface PackConfig {
	library: string;
	title: string;
	prefix: string;
	directory: string;
	package: string;
	import?: string;
	examples?: number;
	dependencies?: string[];
	localElements?: PackLocalElements;
	themeStylesheet?: string;
}
export interface PackExportRequest {
	directory: string;
	revision?: string;
}
export interface PackExportRun {
	library: string;
	directory: string;
	digest: string;
	files: string[];
	keptPackToml: boolean;
}
export interface PackFingerprintCheckRun {
	valid: boolean;
	stale: StaleCopyEntry[];
	changedTags: string[];
	elapsedMs: number;
}
export interface PackIndex {
	bundle: string;
	config: string;
	cases: Record<string, string[]>;
}
export interface PackLocalElements {
	manifest?: string;
	tags?: string[];
}
export type PackReport = Omit<PackBuildRun, 'files'> & { directory: string; };
export interface PackRequest {
	component?: string;
	timeoutMs?: number;
	workers?: number;
	allowFailed?: string[];
	reusePass?: boolean;
}
export interface PackRun extends PackReport {
	written: string[];
	removed: string[];
}
export interface PageCheckError {
	kind: 'render' | 'play' | 'file' | 'page' | 'console' | 'accessibility';
	message: string;
	suggestion?: string;
}
export interface PageCheckOptions {
	root: string;
	configFile?: string;
	executablePath?: string;
}
export interface PageCheckPage {
	story: string;
	id: string;
	valid: boolean;
	errors: PageCheckError[];
	moreErrors?: number;
	undefinedElements: string[];
	notChecked: string[];
	accessibility: { checked: boolean; reason?: string; violations: PageCheckRule[]; undecided: PageCheckRule[]; };
	screenshot: string | null;
}
export interface PageCheckRequest {
	file: string;
	context?: Partial<SpecimenContext>;
	timeoutMs?: number;
}
export interface PageCheckResult {
	file: string;
	valid: boolean;
	errors: PageCheckError[];
	stories: PageCheckPage[];
}
export interface PageCheckRule {
	rule: string;
	impact: string | null;
	help: string;
	targets: string[];
	more?: number;
	detail?: string;
}
export interface PanelCalibrateEvidence {
	visual?: string;
	walk?: string;
}
export interface PanelCalibrateItem {
	item: string;
	summary: string;
	evidence: PanelCalibrateEvidence;
	panelVerdict?: CalibrationVerdict;
}
export interface PanelCalibrateJudgement {
	item: string;
	verdict: CalibrationVerdict;
	reason?: string;
}
export interface PanelCalibrateRecordRequest {
	action: 'record';
	sample: string;
	judgements: PanelCalibrateJudgement[];
}
export type PanelCalibrateRequest = PanelCalibrateSampleRequest | PanelCalibrateRecordRequest;
export interface PanelCalibrateResult {
	sample: string;
	items: PanelCalibrateItem[];
	recorded?: number;
	disagreed?: number;
	disagreementRate?: number;
	reopenedCards?: string[];
	unmeasured: UnmeasuredEntry[];
}
export interface PanelCalibrateSampleRequest {
	action: 'sample';
	count?: number;
	seed?: number;
}
export interface PanelCalibrationSampleRecord {
	version: 1;
	sample: string;
	createdAt: string;
	seed?: number;
	status: 'open' | 'recorded';
	items: { item: string; run: string; summary: string; evidence: PanelCalibrateEvidence; panelVerdict: CalibrationVerdict; }[];
	recordedAt?: string;
	judgements?: PanelCalibrateJudgement[];
	disagreed?: number;
	disagreementRate?: number;
	reopenedCards?: string[];
}
export interface PanelConfig {
	personas?: PersonaDefinition[];
	jobs?: string[];
	scenariosDir?: string;
	driver?: string;
	allowUnverifiedLocal?: boolean;
	changeAuthors?: Record<string, string>;
	memberCostUsd?: number;
}
export interface PanelReviewBudget {
	maxRounds?: number;
	maxCostUsd?: number;
}
export interface PanelReviewCaptures {
	before?: string;
	after?: string;
}
export interface PanelReviewEscalatedItem {
	card: string;
	trigger: EscalationTrigger;
	split?: string;
	question: string;
	evidenceForBothSides: { for: string[]; against: string[]; };
}
export interface PanelReviewOverlap {
	families: string[];
	sharedFindings: number;
	uniqueFindings: number;
}
export interface PanelReviewProvisionalItem {
	item: string;
	summary: string;
	decidedBy: { kind: 'panel'; reviewers: string[]; split: string; };
	provisional: true;
}
export type PanelReviewRequest = PanelReviewRunRequest | PanelReviewWithdrawRequest;
export type PanelReviewResult = PanelReviewRunResult | PanelReviewWithdrawResult;
export interface PanelReviewRunRecord {
	version: 1;
	run: string;
	change: string;
	derivedAuthor?: string;
	round: number;
	panelSize: number;
	jobs: string[];
	target: string;
	appDate: string;
	captures?: PanelReviewCaptures;
	walks: string[];
	families: string[];
	costUsd: number;
	status: 'withdrawn' | 'active';
	createdAt: string;
	withdrawnAt?: string;
	withdrawnReason?: string;
	provisionalItems: StoredProvisionalAgreement[];
	escalatedCards: string[];
	findingKeys: string[];
}
export interface PanelReviewRunRequest {
	action?: 'review';
	change: string;
	author?: string;
	jobs: string[];
	target: string;
	appDate: string;
	captures?: PanelReviewCaptures;
	panelSize?: number;
	budget?: PanelReviewBudget;
	baseline?: string;
}
export interface PanelReviewRunResult {
	run: string;
	round: number;
	panelSize: number;
	walks: string[];
	overlap: PanelReviewOverlap;
	provisional: PanelReviewProvisionalItem[];
	escalated: PanelReviewEscalatedItem[];
	stoppedBy: PanelReviewStoppedBy;
	nextSteps: string[];
	unmeasured: UnmeasuredEntry[];
}
export type PanelReviewStoppedBy = 'budget' | 'converged' | 'gate-regression' | 'no-new-findings' | null;
export interface PanelReviewWithdrawRequest {
	action: 'withdraw';
	run: string;
	reason: string;
}
export interface PanelReviewWithdrawResult {
	run: string;
	withdrawn: true;
	withdrawnCards: string[];
	withdrawnProvisional: number;
	preservedDecidedCards: string[];
	reason: string;
}
export type PanelWalkDriver = (context: PanelWalkDriverContext) => Promise<PanelWalkDriverResult>;
export interface PanelWalkDriverContext {
	job: string;
	script: string;
	expectedSteps: string[];
	persona: PersonaDefinition;
	modality: Modality;
	target: string;
	appDate?: string;
	maxActions: number;
	prompt: string;
	toolbox: ModalityToolbox;
	signal?: AbortSignal;
	allowedOrigins?: readonly string[];
}
export interface PanelWalkDriverResult {
	transcript: string;
	actions?: number;
	journal?: WalkJournalEntry[];
	findings: WalkFinding[];
}
export interface PanelWalkRecord {
	version: 1;
	walk: string;
	recordedUtc: string;
	target: string;
	appDate?: string;
	viewport: { width: number; height: number; };
	allowedTools: string[];
	prompt: string;
	endingLine: string;
	transcript: string;
	journal: WalkJournalEntry[];
	expectedSteps: string[];
	result: PanelWalkResult;
}
export interface PanelWalkRequest {
	job: string;
	persona: string;
	modality: Modality;
	target: string;
	appDate?: string;
	maxActions?: number;
	baselineWalk?: string;
	requestedTools?: string[];
}
export interface PanelWalkResult {
	walk: string;
	job: string;
	persona: string;
	modality: Modality;
	ending: 'done' | 'stopped';
	actions: number;
	path: WalkPathMetrics;
	findings: WalkFinding[];
	comparison?: WalkPairwiseComparison;
	unmeasured: WalkUnmeasuredEntry[];
}
export type PatternApprovalStatus = 'proposed' | 'approved' | 'deprecated';
export interface PatternBatchPreviewEntry {
	pattern: string;
	name: string;
	file: string;
	tags: string[];
	origin: CopyOrigin;
	canAutoRefresh: boolean;
	reason?: string;
}
export interface PatternBatchRefreshResult {
	dryRun: boolean;
	preview?: PatternBatchPreviewEntry[];
	refreshed: PatternSaveResult[];
	downgraded: { pattern: string; name: string; code: 'COPY_DOWNGRADE_REFUSED'; stripped: StrippedItem[]; errors: string[]; differences?: string[]; suggestion?: string; }[];
	failed: { pattern: string; name: string; code: string; message: string; suggestion?: string; }[];
}
export interface PatternCompareBulkEntry {
	pattern: string;
	source: PatternCompareSource;
	counts: { changedHere: number; changedUpstream: number; changedBoth: number; droppedHere: number; addedUpstream: number; declined: number; };
	waivers: number;
}
export interface PatternCompareBulkResult {
	patterns: PatternCompareBulkEntry[];
	nextSteps: string[];
	unmeasured: UnmeasuredEntry[];
}
export interface PatternCompareRequest {
	pattern?: string;
	upstreamVersion?: string;
	onlyChanged?: boolean;
}
export type PatternCompareResult = PatternCompareSingleResult | PatternCompareBulkResult;
export interface PatternCompareSingleResult {
	pattern: string;
	source: PatternCompareSource;
	statements: PatternCompareStatement[];
	waivers: WaivedKeepEntry[];
	nextSteps: string[];
	unmeasured: UnmeasuredEntry[];
}
export interface PatternCompareSource {
	library: string;
	pattern: string;
	baseVersion: string;
	currentVersion: string;
}
export interface PatternCompareStatement {
	id: string;
	section: PatternStatementSection;
	status: PatternCompareStatus;
	waiverReason?: string;
	localText?: string;
	upstreamText?: string;
}
export type PatternCompareStatus = 'unchanged' | 'declined' | 'changed-here' | 'changed-upstream' | 'changed-both' | 'dropped-here' | 'added-upstream';
export interface PatternCoverage {
	obligations: 'patterns@1';
	complete: boolean;
	reason?: string;
	implementations: PatternImplementationCoverage[];
	counts: Record<PatternCoverageLevel, number>;
}
export type PatternCoverageLevel = 'verified' | 'missing' | 'out-of-context' | 'ungated';
export interface PatternDerivedFrom {
	library: string;
	pattern: string;
	version: string;
	revision: string;
	statements: Record<string, string>;
	declined?: Record<string, string>;
}
export interface PatternFile {
	pattern: string;
	summary?: string;
	status?: PatternStatus;
	approvalStatus?: PatternApprovalStatus;
	derivedFrom?: PatternDerivedFrom;
	waivedKeep?: WaivedKeepEntry[];
	replacedBy?: string;
	scope: PatternScope;
	facets?: Record<string, string[]>;
	useWhen?: PatternStatement[];
	avoidWhen?: PatternStatement[];
	keep?: PatternKeepStatement[];
	customize?: PatternStatement[];
	setups?: Record<string, PatternSetup>;
	gates?: Record<string, PatternGate>;
}
export interface PatternForkRequest {
	source: string;
	target?: string;
	bind?: boolean;
}
export interface PatternForkResult {
	pattern: string;
	path: string;
	approvalStatus: 'proposed';
	derivedFrom: PatternDerivedFrom;
	bindingStatus: 'pending-approval' | 'unbound';
	card: string;
	nextSteps: string[];
}
export interface PatternGate {
	setup: string;
	context?: Partial<Omit<SpecimenContext, 'themeMedia'>>;
	scenario: PortableScenarioStep[];
}
export interface PatternImplementationCoverage {
	patternLibrary: string;
	pattern: string;
	kind: 'component' | 'copy' | 'case';
	tag?: string;
	name?: string;
	case?: string;
	contexts?: ImplementationContexts;
	keep: PatternKeepCoverage[];
}
export interface PatternKeepCoverage {
	id: string;
	level: PatternCoverageLevel;
	reason?: string;
}
export interface PatternKeepStatement extends PatternStatement {
	gate?: string;
}
export interface PatternMergeRequest {
	pattern: string;
	upstreamVersion?: string;
	accept?: string[];
	decline?: string[];
	waivers?: WaivedKeepEntry[];
	resolutions?: PatternMergeResolution[];
}
export interface PatternMergeResolution {
	id: string;
	text: string;
	gate?: string;
	setup?: string;
}
export interface PatternMergeResult {
	pattern: string;
	card: string;
	upstreamVersion: string;
	upstreamDigests: Record<string, string>;
	accepted: string[];
	declined: string[];
	stagedStatus: 'proposed';
	nextSteps: string[];
}
export interface PatternSaveRequest {
	pattern?: string;
	name?: string;
	id?: string;
	target?: PatternTarget;
	point?: string;
	checkpoint?: string;
	context?: Partial<SpecimenContext>;
	setup?: string;
	createPattern?: boolean;
	replace?: boolean;
	allowDowngrade?: boolean;
	changeNote?: string;
	lifecycle?: PatternStatus;
	replacedBy?: string;
	refreshStale?: boolean;
	dryRun?: boolean;
}
export interface PatternSaveResult {
	pattern: string;
	implementation: string;
	status: 'complete' | 'draft';
	lifecycle: PatternStatus;
	replacedBy?: string;
	revision: string;
	fingerprint: string;
	tokens: string[];
	themeStylesheet?: string;
	written: string[];
	created: { pattern: boolean; copy: boolean; };
	stripped: StrippedItem[];
	remount: { same: boolean; errors: string[]; differences?: string[]; };
	screenshot: string;
	gaps: ('useWhen' | 'avoidWhen' | 'keep' | 'customize' | 'summary')[];
}
export type PatternScope = 'control' | 'composition';
export interface PatternSetup {
	text: string;
	targets: Record<string, PatternTarget>;
}
export interface PatternSetupBinding {
	library?: string;
	pattern: string;
	setup: string;
}
export interface PatternStatement {
	id: string;
	text: string;
	approvalStatus?: PatternApprovalStatus;
}
export type PatternStatementSection = 'useWhen' | 'avoidWhen' | 'keep' | 'customize';
export type PatternStatus = 'deprecated' | 'stable' | 'preview';
export interface PatternTarget {
	role: string | string[];
	name?: string;
	nameStartsWith?: string;
	nameContains?: string;
}
export interface PersonaDefinition {
	id: string;
	modality: Modality;
	name?: string;
	stance?: string;
	card?: string;
	family?: string;
}
export interface PinnedBaseline {
	clock: string;
	random: 'seeded';
}
export interface Point {
	id: string;
	specimen: string;
	checkpoint?: string;
	context: Record<string, string>;
	element: { ref: string; tag: string; text: string; box: { x: number; y: number; width: number; height: number; }; };
	accessible: { role?: string; name?: string; from?: string; };
	identity: { strongest: 'role-name' | 'component-position' | 'ref'; roleName?: { role: string; name: string; }; componentPosition?: { tag: string; index: number; }; ref: string; };
	component?: { tag: string; module?: string; };
	source: { specimen: { module: string; exportName: string; }; component?: { module: string; }; revision?: string; digest?: string; digests: Record<string, string>; };
	ancestors: PointNodeSummary[];
	neighbourhood: { pageData: true; parent?: PointNodeSummary; siblings: PointNodeSummary[]; children: PointNodeSummary[]; omitted: { siblings: number; children: number; }; };
	pin: { x: number; y: number; };
	check: { command: 'specimen-point-check'; when: 'before editing source for this point'; };
}
export interface PointCheckRequest {
	id: string;
	timeoutMs?: number;
}
export interface PointCheckResult {
	status: 'current' | 'stale';
	changed: string[];
}
export interface PointContextInput {
	viewport?: string | { width: number; height: number; };
	container?: string | { width: number; height?: number; };
	theme?: 'light' | 'dark' | 'high-contrast';
	locale?: string;
	pointer?: 'coarse' | 'fine' | undefined;
	reducedMotion?: 'no-preference' | 'reduce';
	motion?: 'natural' | 'settled';
	themeMedia?: 'browser-default' | undefined;
}
export type PointMoveDirection = 'component' | 'parent' | 'child' | 'next' | 'previous';
export interface PointMoveRequest {
	id: string;
	to: PointMoveDirection;
	index?: number;
	timeoutMs?: number;
}
export interface PointNodeSummary {
	tag: string;
	role?: string;
	name?: string;
}
export type PointRequest = { pointer: string; timeoutMs?: number; } | { id: string; context?: PointContextInput; checkpoint?: string; target: PointTarget; timeoutMs?: number; };
export interface PointResult {
	point: Point;
}
export type PointTarget = { selector: string; } | { role: string; name?: string; };
export type PortableAction = { click: string; } | { focus: string; } | { hover: string; } | { fill: string; value: string; } | { press: string; target?: string; };
export interface PortableEventExpectation {
	event: StandardDomEvent;
	target?: string;
	since: string;
	timeoutMs?: number;
	absent?: boolean;
}
export type PortableExpectation = A11yExpectation | FocusExpectation | LayoutExpectation | PortableEventExpectation | Omit<FormExpectation, 'id'> | Omit<ValidityExpectation, 'id'>;
export type PortableScenarioStep = { id: string; action: PortableAction; } | { id: string; expect: PortableExpectation; };
export interface Preview extends Annotations<Args> {
	initialGlobals?: Record<string, unknown>;
	globalTypes?: Record<string, unknown>;
}
export interface ProfileBaseline {
	storyId?: string;
	runner?: string;
	baseUrl?: string;
	viewport: string;
	checkpoint?: string;
	browser?: string;
	runs: number;
	capturedAt: string;
	source?: { revision: string | null; dirty: boolean | null; };
	summary: { paints?: Partial<{ firstContentfulPaintMs: MetricSummary | null; }> | undefined; timings?: Partial<{ domContentLoadedMs: MetricSummary | null; loadMs: MetricSummary | null; readyMs: MetricSummary | null; captureMs: MetricSummary | null; }> | undefined; dom?: Partial<{ totalElements: MetricSummary | null; customElements: MetricSummary | null; shadowHosts: MetricSummary | null; }> | undefined; resources?: Partial<{ requestCount: MetricSummary | null; transferSizeBytes: MetricSummary | null; }> | undefined; memory?: Partial<{ usedJSHeapSizeBytes: MetricSummary | null; }> | undefined; console?: Partial<{ errorCount: number; warningCount: number; }> | undefined; };
	budgets: { firstContentfulPaintMs?: number | null; totalElements?: number | null; requestCount?: number | null; transferSizeBytes?: number | null; usedJSHeapSizeBytes?: number | null; consoleErrorCount?: number | null; consoleWarningCount?: number | null; };
	notes: string[];
}
export interface ProfileBaselines {
	version?: string;
	description?: string;
	stories: Record<string, ProfileBaseline>;
}
export interface ProfileComparison {
	status: 'passed' | 'failed' | 'warnings' | 'not-comparable';
	reason?: string;
	baseline: { capturedAt: string; runs: number; runner: string | null; };
	errors: ProfileFinding[];
	warnings: ProfileFinding[];
}
export interface ProfileFinding {
	code: string;
	metric: string;
	current: number;
	allowed: number;
	message: string;
}
export interface ProfileFlag {
	code: string;
	severity: 'warning' | 'high';
	message: string;
}
export interface ProfileReport {
	id: string;
	checkpoint: string;
	runs: number;
	viewport: string | null;
	browser: string | null;
	samples: ProfileSample[];
	summary: ProfileSummary | null;
	flags: ProfileFlag[];
	comparison: ProfileComparison | null;
	provenance: { runner: string; capturedAt: string; source: { revision: string | null; dirty: boolean | null; } | null; };
	error?: string;
}
export interface ProfileRequest {
	id?: string;
	filter?: SuiteFilter;
	runs?: number;
	checkpoint?: string;
	context?: Partial<SpecimenContext>;
	timeoutMs?: number;
}
export interface ProfileRun {
	reports: ProfileReport[];
	counts: { total: number; passed: number; warnings: number; failed: number; notComparable: number; noBaseline: number; errored: number; };
	orphanedBaselines: string[];
	elapsedMs: number;
}
export interface ProfileSample {
	firstContentfulPaintMs: number | null;
	domContentLoadedMs: number;
	loadMs: number;
	readyMs: number;
	captureMs: number;
	totalElements: number;
	customElements: number;
	shadowHosts: number;
	requestCount: number;
	transferSizeBytes: number;
	usedJSHeapSizeBytes: number;
	consoleErrors: number;
	consoleWarnings: number;
}
export interface ProfileSummary {
	paints: { firstContentfulPaintMs: MetricSummary | null; };
	timings: { domContentLoadedMs: MetricSummary | null; loadMs: MetricSummary | null; readyMs: MetricSummary | null; captureMs: MetricSummary | null; };
	dom: { totalElements: MetricSummary | null; customElements: MetricSummary | null; shadowHosts: MetricSummary | null; };
	resources: { requestCount: MetricSummary | null; transferSizeBytes: MetricSummary | null; };
	memory: { usedJSHeapSizeBytes: MetricSummary | null; };
	console: { errorCount: number; warningCount: number; };
}
export const REFUSAL_SCOPE_VALUES: readonly ['unsafe', 'wrong-for-context', 'not-a-priority'];
export const RELEASES_DIR: 'specimens/releases';
export const RELEASE_ID_PATTERN: RegExp;
export const RUN_ID_LENGTH: 12;
export const RUN_ID_PATTERN: RegExp;
export interface RecordDecisionOptions {
	decidedBy?: DecisionActor;
	humanConfirmed?: boolean;
	invokingActorKind?: 'person' | 'script' | 'test' | 'human' | 'agent' | 'service';
	actorId?: string;
	changeAuthor?: string;
	expectedCardDigests?: Readonly<Record<string, string>>;
	now?: () => Date;
	resolveReviewItem?: (item: string) => Promise<ResolvedReviewItem>;
}
export interface RecordedContext extends SpecimenContext {
	pixelRatio: number;
	observed: { width: number; height: number; media: boolean; colorScheme: 'light' | 'dark'; contrast: 'more' | 'less' | 'custom' | 'no-preference'; reducedMotion: 'reduce' | 'no-preference'; language: string; devicePixelRatio: number; };
	resources: CaptureResources;
}
export type RefusalScope = 'unsafe' | 'wrong-for-context' | 'not-a-priority';
export interface RegionExtract {
	tag: string;
	html: string;
	css: string;
	scripts: number;
	handlers: number;
	bindings: Record<string, string[]>;
	texts: Record<string, string>;
	rules: string[];
	own: string[];
	ownSheet: string;
	ancestors: string[];
	globals: string[];
	unmanifested: string[];
	removed: string[];
	tags: string[];
	kept: string[];
}
export interface RegionExtractRequest {
	ref: string;
	allowedTags: string[];
	audit?: boolean;
}
export interface ResolvedJobCapture {
	after: string;
	name: string;
	step: number;
	key: string;
	before: JobBeforeAction[];
}
export interface ResolvedReviewItem {
	entry: DecisionAnswerEntry;
	afterSet: string;
	touchedChoices: string[];
	question: string;
}
export interface RestoreDecisionOptions {
	entries?: readonly SpecimenEntry[];
	modules?: Readonly<Record<string, string>>;
	checkExport?: (variant: string, entry?: SpecimenEntry) => Promise<boolean>;
}
export interface ReviewBlockingItem {
	kind: 'rejected' | 'unavailable' | 'axe-failed';
	ids: string[];
	item?: string;
	reason?: string;
	violations?: string[];
}
export interface ReviewCaptureRef {
	key: string;
	before?: string;
	after: string;
}
export interface ReviewDecisionRef {
	decision: string;
	reason: string;
}
export interface ReviewOpenItem {
	item: string;
	kind: 'changed' | 'insufficient-evidence' | 'incomplete-check';
	ids: string[];
	cause?: DecisionAnswerCause;
	check?: string;
	limitation?: string;
	question: string;
	options: ['accept', 'reject'];
	captures: ReviewCaptureRef[];
	decisions: ReviewDecisionRef[];
	note?: string;
}
export interface ReviewPageAnswerSummary {
	decision: string;
	kind: 'answer' | 'choice';
	chosen: string;
	item: string;
	ids: string[];
	reason: string;
	decidedAt: string;
	decidedBy: DecisionActor;
	status: 'rejected' | 'answered';
}
export interface ReviewPageCapturePreview {
	key: string;
	beforeScreenshot: string | null;
	afterScreenshot: string | null;
}
export interface ReviewPageData extends ReviewResult {
	theme: string;
	previews: Record<string, ReviewPageCapturePreview[]>;
	matchedAnswers: ReviewPageAnswerSummary[];
}
export interface ReviewRequest {
	before: string;
	after: string;
	ids?: string[];
}
export interface ReviewResult {
	before: ReviewSetSummary;
	after: ReviewSetSummary;
	open: ReviewOpenItem[];
	blocking: ReviewBlockingItem[];
	settled: ReviewSettledCounts;
	page: string;
}
export interface ReviewSetSummary {
	set: string;
	label?: string;
	revision: string | null;
	dirty: boolean | null;
}
export interface ReviewSettledCounts {
	unchanged: number;
	kept: number;
	answered: number;
}
export interface RunPanelCalibrateOptions {
	humanConfirmed?: boolean;
	invokingActorKind?: 'person' | 'panel' | 'script' | 'test' | 'agent';
	actorId?: string;
	now?: () => Date;
}
export interface RunPanelReviewOptions {
	actorId?: string;
	changeAuthor?: string;
	driver?: PanelWalkDriver;
	timeoutMs?: number;
	signal?: AbortSignal;
	blindJudge?: BlindWalkJudge;
	now?: () => Date;
	recordProvisional?: (input: { items: string[]; chosen: 'accept' | 'reject'; reason: string; reviewers: string[]; split: string; changeAuthor: string; }) => Promise<{ decision?: string; } | undefined>;
}
export type RunRequest = Omit<CaptureRequest, 'checkpoint' | 'set'> & { capture?: SuiteCapture; };
export const SAMPLE_ID_LENGTH: 12;
export const SAMPLE_ID_PATTERN: RegExp;
export type ScenarioStep = { id?: string; action: SpecimenAction; } | { id?: string; command: { runner: string; name: string; target: string; input?: unknown; }; } | { id?: string; expect: Expectation; } | { capture: string; };
export type SpecimenAction = { click: string; } | { focus: string; } | { hover: string; } | { fill: string; value: string; } | { press: string; target?: string; };
export interface SpecimenContext {
	viewport: { width: number; height: number; };
	container?: { width: number; height?: number; };
	theme: 'light' | 'dark' | 'high-contrast';
	locale: string;
	pointer?: 'coarse' | 'fine';
	reducedMotion: 'no-preference' | 'reduce';
	motion: 'natural' | 'settled';
	themeMedia?: 'browser-default';
}
export interface SpecimenDefinition {
	args?: Record<string, unknown>;
	render?: (args: Record<string, unknown>) => HTMLElement | MountHandle | Promise<HTMLElement | MountHandle>;
	targets?: Record<string, Target>;
	scenario?: ScenarioStep[];
	ready?: () => void | Promise<void>;
	dispose?: () => void | Promise<void>;
	a11y?: NativeAccessibility;
	events?: EventDeclaration[];
	coverage?: CoverageClaim[];
	patternSetup?: PatternSetupBinding;
	contexts?: ImplementationContexts;
}
export interface SpecimenEntry {
	id: string;
	title: string;
	module: string;
	exportName: string;
	kind?: SpecimenListKind;
	component?: string;
	story?: StoryIdentity;
	job?: JobConfig;
	themes?: ThemeSupport;
	patternSetup?: PatternSetupBinding;
	pattern?: SpecimenListPatternMeta;
	contexts?: ImplementationContexts;
	observe?: Record<string, string[]>;
	state?: Record<string, StateWatch>;
	remount?: string;
	extract?: RegionExtractRequest;
	isolated?: boolean;
}
export interface SpecimenListFilter {
	kind?: SpecimenListKind;
	component?: string;
	pattern?: string;
	match?: string;
	limit?: number;
	after?: string;
}
export type SpecimenListKind = 'component' | 'story' | 'job' | 'gate' | 'native';
export interface SpecimenListPatternMeta {
	library: string;
	pattern: string;
	setup: string;
	gate?: string;
}
export interface SpecimenModule {
	default?: { component?: string; args?: Record<string, unknown>; render?: SpecimenDefinition['render']; };
	[name: string]: unknown;
}
export type SpecimenTheme = 'light' | 'dark' | 'high-contrast';
export interface StaleCopyEntry {
	file: string;
	pattern: string;
	name: string;
	reason: 'fingerprint';
	tags: string[];
	origin: CopyOrigin;
}
export type StandardDomEvent = 'change' | 'input' | 'submit' | 'reset';
export interface StateClaimRecord {
	kind: 'claim';
	tag: string;
	element: number;
	property: string;
	checked: boolean;
}
export interface StateEventRecord {
	type: string;
	detail: unknown;
}
export interface StateExpectation {
	target: string;
	state: { property?: string; attribute?: string; equals: string | number | boolean | null; };
	timeoutMs?: number;
	id?: string;
}
export type StateRecord = StateWindowRecord | StateClaimRecord;
export interface StateWatch {
	watched: string[];
	properties?: string[];
	controls: string[];
}
export interface StateWindowRecord {
	kind: 'person' | 'script';
	tag: string;
	element: number;
	property: string;
	before: unknown;
	after: unknown;
	assigned?: unknown;
	siblings?: Record<string, { before: unknown; after: unknown; }>;
	events: StateEventRecord[];
	form?: { before: unknown[]; after: unknown[]; };
}
export interface StoredProvisionalAgreement {
	item: string;
	summary: string;
	verdict: 'accept' | 'reject';
	decidedBy: { kind: 'panel'; reviewers: string[]; split: string; };
	evidence: { visual?: string; walk?: string; };
	decisionId?: string;
	withdrawn?: boolean;
}
export interface StoriesSpecifier {
	directory: string;
	files?: string;
	titlePrefix?: string;
}
export interface StoryContext<TArgs = Args> {
	id: string;
	name: string;
	story: string;
	title: string;
	kind: string;
	componentId: string;
	component?: string;
	tags: string[];
	parameters: Record<string, unknown>;
	initialArgs: Partial<TArgs>;
	args: TArgs;
	argTypes: Record<string, unknown>;
	globals: Record<string, any>;
	storyGlobals: Record<string, unknown>;
	loaded: Record<string, unknown>;
	viewMode: 'story';
	abortSignal: AbortSignal;
	canvasElement: HTMLElement;
	step(label: string, play: (context: StoryContext<TArgs>) => unknown): Promise<void> | void;
	context: StoryContext<TArgs>;
}
export interface StoryIdentity {
	name: string;
	tags: string[];
	play: 'unknown' | 'absent' | 'present';
	unresolved: { level: 'meta' | 'story'; field: string; reason: string; }[];
	annotations: { meta: string[]; story: string[]; };
}
export type StoryObj<T = Args> = T extends Meta<infer TArgs> ? unknown extends TArgs ? Story<T> : Story<TArgs> : Story<T>;
export interface StoryOutcome {
	status: 'passed' | 'failed' | 'skipped' | 'excluded';
	play: 'none' | 'ran';
	failures: { category: 'render' | 'play' | 'a11y' | 'settled-a11y' | 'error'; message: string; }[];
	a11y: AxeOutcome;
	settled?: AxeOutcome;
}
export interface StoryRun {
	id: string;
	outcome: StoryOutcome;
	observation: Observation | null;
}
export interface StrippedItem {
	kind: StrippedKind;
	count: number;
	detail?: string;
}
export type StrippedKind = 'script' | 'handler' | 'bound-data' | 'unmanifested-element';
export interface SuggestRequest {
	component?: string;
	pattern?: string;
	gaps?: string[];
	workers?: number;
	timeoutMs?: number;
}
export interface SuggestRun {
	component?: string;
	status: 'unverified';
	file: string;
	source: string;
	entries: { id: string; title: string; module: string; exportName: string; component?: string; patternSetup?: PatternSetupBinding; }[];
	suggestions: { obligation: string; exportName: string; note?: string; placeholder?: boolean; }[];
	skipped: { obligation: string; reason: string; }[];
	elapsedMs: number;
}
export type SuiteCapture = 'failed' | 'none' | 'all';
export interface SuiteFilter {
	ids?: string[];
	file?: string;
	tags?: string[];
	match?: string;
	kind?: ('story' | 'gate' | 'native')[];
	pattern?: string;
}
export interface SuiteRequest {
	filter?: SuiteFilter;
	context?: Partial<SpecimenContext>;
	timeoutMs?: number;
	workers?: number;
	retry?: boolean;
	flakeCap?: number;
	capture?: SuiteCapture;
}
export interface SuiteRun {
	outcome: 'passed' | 'failed' | 'passed-with-flake' | 'failed-after-retry';
	counts: { total: number; passed: number; failed: number; flaky: number; skipped: number; excluded: number; outOfContext: number; };
	retry: { ran: boolean; reason?: string; };
	stories: SuiteStory[];
	workers: number;
	elapsedMs: number;
	sourcesChanged: boolean;
}
export interface SuiteStory {
	id: string;
	file: string;
	title: string;
	name: string;
	flakeId: string;
	status: 'passed' | 'failed' | 'out-of-context' | 'skipped' | 'excluded' | 'flaky';
	attempts: (StoryOutcome | GateOutcome)[];
	observation: Observation | null;
}
export type Target = { selector: string; } | { role: string | string[]; name?: string; nameStartsWith?: string; nameContains?: string; };
export interface ThemeReport {
	id: string;
	title: string;
	component?: string;
	status: ThemeStatus;
	declared: ThemeSupport | null;
	frames: { theme: SpecimenTheme; rendered: SpecimenTheme | null; changed: number | null; reason?: string; }[];
	reason?: string;
}
export type ThemeStatus = 'unavailable' | 'declared' | 'follows' | 'pinned' | 'undeclared' | 'contradicted';
export interface ThemeSupport {
	supported: ('light' | 'dark' | 'high-contrast')[];
	basis: 'declared';
	reason?: string;
}
export interface ThemesRequest {
	id?: string;
	filter?: SuiteFilter;
	themes?: ('light' | 'dark' | 'high-contrast')[];
	checkpoint?: string;
	context?: Partial<SpecimenContext>;
	threshold?: number;
	timeoutMs?: number;
	workers?: number;
}
export interface ThemesRun {
	themes: ('light' | 'dark' | 'high-contrast')[];
	checkpoint: string;
	threshold: number;
	valid: boolean;
	reports: ThemeReport[];
	counts: Record<ThemeStatus, number> & { total: number; };
	workers: number;
	elapsedMs: number;
}
export const UNIVERSAL_FORBIDDEN_TOOLS: readonly ['dom_query', 'a11y_tree', 'selector', 'eval', 'journal', 'find_by_name'];
export interface UndecidedComparison {
	set: string;
	ids: string[];
}
export interface UnmeasuredEntry {
	area: string;
	reason: string;
	addToMeasure: string;
}
export interface ValidationIssue {
	severity: 'warning' | 'error' | 'deferred';
	code: string;
	message: string;
	suggestion: string;
	id?: string;
	importPath?: string;
	exportName?: string;
	field?: string;
}
export interface ValidationReport {
	valid: boolean;
	scope: 'static';
	checked: number;
	issues: ValidationIssue[];
}
export interface ValidationTarget {
	id?: string;
	file?: string;
}
export interface ValidityExpectation {
	target: string;
	validity: { valid: boolean; };
	timeoutMs?: number;
	id?: string;
}
export const WALKS_DIR: 'walks';
export const WALK_ID_LENGTH: 12;
export const WALK_ID_PATTERN: RegExp;
export interface WaivedKeepEntry {
	id: string;
	reason: string;
}
export interface WalkFinding {
	summary: string;
	evidence: 'observed' | 'hypothesis';
	where: string;
}
export interface WalkJournalEntry {
	command: string;
	recordId?: string;
	mutation?: boolean;
	success: boolean;
	expectedRefusal?: boolean;
	undo?: boolean;
	readOnly?: boolean;
}
export interface WalkPairwiseComparison {
	baselineWalk: string;
	method: 'blind-pairwise-report';
	worse: 'same' | 'baseline' | 'current';
	why: string;
}
export interface WalkPathMetrics {
	done: boolean;
	failed: number;
	repeats: number;
	outside: number;
	deviations: number;
}
export interface WalkUnmeasuredEntry {
	area: string;
	reason: string;
	addToMeasure: string;
}
```

## `(not exported)`

Declared by the package and reached from its exports without being exported.

```ts
declare interface Annotations<TArgs> {
	args?: Partial<TArgs>;
	argTypes?: { [K in keyof TArgs]?: Record<string, unknown> | undefined; } & Record<string, unknown>;
	parameters?: Record<string, unknown>;
	decorators?: Decorator<TArgs> | Decorator<TArgs>[];
	loaders?: unknown;
	beforeEach?: (context: StoryContext<TArgs>) => unknown;
	render?: (args: TArgs, context: StoryContext<TArgs>) => unknown;
	play?: (context: StoryContext<TArgs>) => Promise<void> | void;
	tags?: string[];
	globals?: Record<string, unknown>;
}
declare interface BriefPackOptions {
	root: string;
	configFile?: string;
	packs?: readonly string[];
	anyPack?: boolean;
}
declare interface CaptureSetHost {
	root: string;
	entries: readonly SpecimenEntry[];
	workers: number;
	prepare(): Promise<void>;
	sourceState(): Promise<{ revision: string | null; dirty: boolean | null; }>;
	render(options: { entry: SpecimenEntry; context: SpecimenContext; checkpoint: string; axe: boolean; screenshot: string; timeoutMs?: number; }): Promise<Observation>;
	runJob?: (options: { entry: SpecimenEntry; context: SpecimenContext; axe: boolean; stagingDir: string; timeoutMs?: number; }) => Promise<WriteCaptureSetItem[]>;
	localLibrary?: string;
}
declare interface CheckedJobEntry {
	id: string;
	module: string;
	scenario: string;
}
declare interface CoverageReport {
	complete: boolean;
	components: ComponentCoverage[];
	counts: Record<CoverageLevel, number>;
	waived: number;
	unusedWaivers: { component: string; obligation: string; reason: string; }[];
	invalidClaims: InvalidClaim[];
}
declare interface ExternalPattern {
	library: string;
	pattern: string;
	file: string;
	source: string;
	data: PatternFile;
}
declare interface GuideProblem {
	severity: 'warning' | 'error' | 'deferred';
	code: GuideProblemCode;
	message: string;
	file?: string;
	field?: string;
}
declare type GuideProblemCode = 'GUIDE_PATTERN_INVALID' | 'GUIDE_NO_FILES' | 'GUIDE_UNREADABLE' | 'GUIDE_JSON_INVALID' | 'GUIDE_SCHEMA_INVALID' | 'GUIDE_TEXT_TOO_LONG' | 'GUIDE_TEXT_INVALID' | 'GUIDE_UNKNOWN_TAG' | 'GUIDE_UNKNOWN_MEMBER' | 'GUIDE_DUPLICATE_TAG' | 'GUIDE_DUPLICATE_ID' | 'GUIDE_SOURCE_FAILED';
declare interface InvalidClaim {
	specimen: string;
	target: string;
	obligation: string;
	reason: string;
}
declare interface JobValidationResult {
	checked: number;
	entries: CheckedJobEntry[];
	issues: ValidationIssue[];
}
declare type LoadedComponentGuide = { tag: string; summary?: string | undefined; status?: 'deprecated' | 'stable' | 'preview' | undefined; replacedBy?: string | undefined; usage?: { id: string; text: string; members?: string[] | undefined; }[] | undefined; a11y?: { id: string; text: string; members?: string[] | undefined; }[] | undefined; roles?: { state: string; role: string; name?: string | undefined; }[] | undefined; detail?: string | undefined; implements?: (string | { library: string; pattern: string; })[] | undefined; contexts?: { reason: string; viewport?: { minWidth?: number | undefined; maxWidth?: number | undefined; minHeight?: number | undefined; maxHeight?: number | undefined; } | undefined; themes?: ('light' | 'dark' | 'high-contrast')[] | undefined; } | undefined; state?: ({ kind: 'number' | 'boolean' | 'choice' | 'text' | 'choices'; property: string; event: string; binds: 'control'; label?: 'slot' | { property: string; } | { attribute: string; } | undefined; choices?: { property: string; valueKey?: string | undefined; labelKey?: string | undefined; } | { selector: string; valueProperty?: string | undefined; valueAttribute?: string | undefined; labelProperty?: string | undefined; labelAttribute?: string | undefined; } | undefined; descriptionProperty?: string | undefined; errorProperty?: string | undefined; disabledProperty?: string | undefined; readOnlyProperty?: string | undefined; requiredProperty?: string | undefined; minProperty?: string | undefined; maxProperty?: string | undefined; maxLengthProperty?: string | undefined; format?: 'date' | 'email' | 'time' | 'color' | undefined; also?: ('change' | 'input')[] | undefined; personMethods?: string[] | undefined; } | { property: string; event: string; binds: 'view'; lifecycle?: true | undefined; reasons?: string[] | undefined; also?: ('change' | 'input')[] | undefined; personMethods?: string[] | undefined; })[] | undefined; stateless?: string | undefined; } & { file: string; };
declare interface LoadedConfig {
	root: string;
	file: string;
	config: BenchConfig;
	entries: SpecimenEntry[];
	modules: Record<string, string>;
	digest: string;
	stories?: { discovery: Discovery; preview?: string; };
	plugins: string[];
	schemas: Record<string, ComponentSchema>;
	manifestFile?: string | null;
	manifestDigest?: string | null;
	manifestDirectory: string | null;
	protectedFields?: Record<string, string[]>;
	staticDirs: { from: string; to: string; }[];
	baselines?: string;
	guides?: LoadedGuides;
	patterns?: LoadedPatterns;
	gateCases?: SynthesizedGateCase[];
	jobSourceModules: string[];
	jobValidation?: JobValidationResult;
}
declare interface LoadedCopy {
	record: CopySourceRecord;
	html: string;
	css: string;
	files: { json: string; html: string; css: string; };
	patternFile: string;
	current: boolean;
}
declare type LoadedGuideRule = { id: string; text: string; appliesTo: { tags?: string[] | undefined; attributes?: string[] | undefined; }; } & { file: string; index: number; };
declare interface LoadedGuides {
	files: string[];
	sources?: string[];
	components: LoadedComponentGuide[];
	rules: LoadedGuideRule[];
	problems: GuideProblem[];
}
declare type LoadedPatternFile = PatternFile & { file: string; };
declare interface LoadedPatterns {
	files: string[];
	patterns: LoadedPatternFile[];
	external: Record<string, ExternalPattern>;
	sources: string[];
	storySetups: Record<string, { patternSetup?: PatternSetupBinding; contexts?: ImplementationContexts; }>;
	copies?: LoadedCopy[];
	problems: PatternProblem[];
}
declare type Matchers<T> = { toEqual: (expected: unknown) => Promise<void>; toStrictEqual: (expected: unknown) => Promise<void>; toBe: (expected: unknown) => Promise<void>; toMatch: (expected: string | RegExp) => Promise<void>; toMatchObject: (expected: object | any[]) => Promise<void>; toContain: (item: unknown) => Promise<void>; toContainEqual: (item: unknown) => Promise<void>; toBeTruthy: () => Promise<void>; toBeFalsy: () => Promise<void>; toBeGreaterThan: (num: number | bigint) => Promise<void>; toBeGreaterThanOrEqual: (num: number | bigint) => Promise<void>; toBeLessThan: (num: number | bigint) => Promise<void>; toBeLessThanOrEqual: (num: number | bigint) => Promise<void>; toBeNaN: () => Promise<void>; toBeUndefined: () => Promise<void>; toBeNull: () => Promise<void>; toBeDefined: () => Promise<void>; toBeInstanceOf: (expected: unknown) => Promise<void>; toHaveLength: (length: number) => Promise<void>; toHaveProperty: (property: string | (string | number)[], value?: unknown) => Promise<void>; toBeCloseTo: (number: number, numDigits?: number | undefined) => Promise<void>; toHaveBeenCalledTimes: (times: number) => Promise<void>; toBeCalledTimes: (times: number) => Promise<void>; toHaveBeenCalled: () => Promise<void>; toBeCalled: () => Promise<void>; toHaveBeenCalledWith: (...args: any[]) => Promise<void>; toBeCalledWith: (...args: any[]) => Promise<void>; toHaveBeenNthCalledWith: (n: number, ...args: any[]) => Promise<void>; nthCalledWith: (nthCall: number, ...args: any[]) => Promise<void>; toHaveBeenLastCalledWith: (...args: any[]) => Promise<void>; lastCalledWith: (...args: any[]) => Promise<void>; toThrow: (expected?: string | RegExp | Error | Constructable | undefined) => Promise<void>; toThrowError: (expected?: string | RegExp | Error | Constructable | undefined) => Promise<void>; toReturn: () => Promise<void>; toHaveReturned: () => Promise<void>; toReturnTimes: (times: number) => Promise<void>; toHaveReturnedTimes: (times: number) => Promise<void>; toReturnWith: (value: unknown) => Promise<void>; toHaveReturnedWith: (value: unknown) => Promise<void>; toHaveLastReturnedWith: (value: unknown) => Promise<void>; lastReturnedWith: (value: unknown) => Promise<void>; toHaveNthReturnedWith: (nthCall: number, value: unknown) => Promise<void>; nthReturnedWith: (nthCall: number, value: unknown) => Promise<void>; toSatisfy: (matcher: (value: any) => boolean, message?: string | undefined) => any; toBeOneOf: (sample: unknown[]) => any; } & matchersStandalone.TestingLibraryMatchers<any, Promise<void>>;
declare interface ModalityToolboxOptions {
	maxActions?: number;
	signal?: AbortSignal;
}
declare interface ParsedWalkEnding {
	ending: 'done' | 'stopped';
	endingLine: string;
	malformed: boolean;
}
declare interface PatternProblem {
	severity: 'warning' | 'error' | 'deferred';
	code: PatternProblemCode;
	message: string;
	id?: string;
	file?: string;
	exportName?: string;
	field?: string;
}
declare type PatternProblemCode = 'DUPLICATE_ID' | 'PATTERN_UNKNOWN' | 'GATE_NOT_PORTABLE' | 'SETUP_UNKNOWN' | 'GATE_UNKNOWN' | 'TARGET_UNKNOWN' | 'WAIVER_REASON_REQUIRED' | 'PATTERN_APPROVAL_MISMATCH' | 'PATTERN_SCHEMA_INVALID' | 'PATTERN_TEXT_TOO_LONG' | 'PATTERN_TEXT_INVALID' | 'PATTERN_JSON_INVALID' | 'PATTERN_UNREADABLE' | 'COPY_ORIGIN_UNKNOWN' | 'COPY_REVISION_STALE';
declare interface RecordDesignReleaseOptions {
	decidedBy?: { kind: 'person' | 'panel' | 'script' | 'test'; id?: string; channel?: 'review-page' | 'cli' | 'mcp-relay'; };
	actor?: { kind: 'person' | 'agent' | 'script' | 'test'; id?: string; channel?: 'review-page' | 'cli' | 'mcp-relay'; };
	humanConfirmed?: boolean;
	now?: () => Date;
}
declare interface StoryPatternBinding {
	id: string;
	patternSetup?: unknown;
	contexts?: unknown;
}
```
