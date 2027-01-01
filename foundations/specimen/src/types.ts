import type { ComponentCoverage, CoverageLevel } from './coverage.js';
import type { ComponentSchema, JobDriverResult } from './plugin.js';
import type { StateRecord, StateWatch } from './state-types.js';

/** Public contracts: native specimens, retained stories and their plugins. */
export const CAPTURE_VERSION = '0.10' as const;
export const NORMALIZATION_VERSION = '0.2' as const;

export type * from './brief-types.js';
export type * from './card-types.js';
export type { Args, Decorator, Meta, Preview, StoryContext, StoryObj } from './csf-types.js';
export type * from './decision-types.js';
export type * from './design-types.js';
export type * from './note-types.js';
export type * from './observe-types.js';
export type * from './pack-types.js';
export type * from './panel-review-types.js';
export type * from './pattern-types.js';
export type * from './point-types.js';
export type * from './review-types.js';
export type * from './state-types.js';

import type { PackConfig } from './pack-types.js';
import type {
	A11yExpectation,
	FocusExpectation,
	GateOutcome,
	ImplementationContexts,
	LayoutExpectation,
	PatternCoverage,
	PatternSetupBinding,
	SpecimenListPatternMeta,
} from './pattern-types.js';

export interface SpecimenContext {
	viewport: { width: number; height: number };
	container?: { width: number; height?: number };
	/** `high-contrast` is the light color scheme with `prefers-contrast: more`. */
	theme: 'light' | 'dark' | 'high-contrast';
	locale: string;
	pointer?: 'coarse' | 'fine';
	reducedMotion: 'reduce' | 'no-preference';
	motion: 'natural' | 'settled';
	/**
	 * Absent: the theme also sets the media it implies (`prefers-color-scheme`,
	 * `prefers-contrast`). `browser-default`: the theme is applied by the page alone and media
	 * keep the browser's defaults, as Storybook's Vitest runner leaves them for a retained story.
	 */
	themeMedia?: 'browser-default';
}
/** A theme a specimen renders in. */
export type SpecimenTheme = SpecimenContext['theme'];
/**
 * The themes an entry is meant to render in, when it does not follow every theme: an auth page
 * that is always light, say. A retained story declares it with a tag, `light-only`,
 * `dark-only` or `high-contrast-only`, on the story or its meta; a native specimen with its
 * `themes` field. An entry with none follows the theme.
 */
export interface ThemeSupport {
	/** The themes it supports, in the order light, dark, high contrast. */
	supported: SpecimenTheme[];
	basis: 'declared';
	/** Why, in a line: "matches the marketing site". */
	reason?: string;
}
export type Target =
	| { selector: string }
	| {
			role: string | string[];
			name?: string;
			nameStartsWith?: string;
			nameContains?: string;
	  };
export type SpecimenAction =
	| { click: string }
	| { focus: string }
	| { hover: string }
	| { fill: string; value: string }
	| { press: string; target?: string };
export type ScenarioStep =
	| {
			id?: string;
			action: SpecimenAction;
	  }
	| {
			id?: string;
			/** An explicit command through a named plugin runner, on a declared target. */
			command: { runner: string; name: string; target: string; input?: unknown };
	  }
	| {
			id?: string;
			/** What must hold here. A claim names this step's id to link it to an obligation. */
			expect: Expectation;
	  }
	| { capture: string };
/** A declared event, on a declared target or, with none, anywhere its listener can see. */
export interface EventDeclaration {
	type: string;
	target?: string;
}
export interface EventExpectation {
	event: string;
	target?: string;
	/** The step whose start begins the interval, so an earlier event cannot satisfy this. */
	since: string;
	/** How long to wait for it, within the render's deadline. Defaults to 1,000 ms. */
	timeoutMs?: number;
	/** It must not happen: the wait runs out, and the event was not seen. */
	absent?: boolean;
	/** The step's id, which a run records. */
	id?: string;
}
/** A live property or an attribute of a declared target. Give one of the two. */
export interface StateExpectation {
	target: string;
	state: { property?: string; attribute?: string; equals: string | number | boolean | null };
	timeoutMs?: number;
	id?: string;
}
/** An entry in the real `FormData` of the target's form; a `null` value means no such entry. */
export interface FormExpectation {
	target: string;
	form: { name: string; value: string | null };
	timeoutMs?: number;
	id?: string;
}
/** What the target's own `checkValidity()` answers. */
export interface ValidityExpectation {
	target: string;
	validity: { valid: boolean };
	timeoutMs?: number;
	id?: string;
}
export type Expectation =
	| EventExpectation
	| StateExpectation
	| FormExpectation
	| ValidityExpectation
	| (A11yExpectation & { id?: string })
	| (FocusExpectation & { id?: string })
	| (LayoutExpectation & { id?: string });
/**
 * A specimen's claim that named expectations prove an obligation, on a declared target at a
 * checkpoint. Coverage checks it against the run: a claim asserts nothing it does not show.
 */
export interface CoverageClaim {
	target: string;
	/** As a coverage report names it, such as `property:disabled=true` or `form:validity`. */
	obligation: string;
	checkpoint: string;
	/** Ids of `expect` steps at or before the checkpoint. */
	expectations: string[];
}
/** An expectation that ran and held, or a play's report of one. */
export interface ExpectationRecord {
	id: string;
	kind: 'event' | 'state' | 'form' | 'validity' | 'a11y' | 'focus' | 'layout' | 'play';
	target: string | null;
	event?: string;
	/** What it found: the property, form entry or validity. */
	detail?: unknown;
}
export interface ClaimRecord {
	target: string;
	/** The target's reference in this capture; `null` when it never resolved. */
	ref: string | null;
	obligation: string;
	checkpoint: string;
	expectations: string[];
	source: 'declared' | 'play';
	/** A play's `guide:` claim only: whether it gave the check that `claim()` ran. */
	checked?: boolean;
}
export interface EvidenceChannel {
	expectations: ExpectationRecord[];
	claims: ClaimRecord[];
	/** Commands the scenario ran, by name. */
	commands: string[];
	/** In a coverage or contract run: tags in a form that `new FormData(form)` read, a play's included. */
	formData: string[];
	/** In such a run: tags whose validity something checked, with their shadow hosts. */
	validity: string[];
	/** In such a run: `tag:attribute` for each attribute set on a watched tag. */
	attributesSet: string[];
	/** In such a run: the play's `person` and `script` windows and `state:` claims, in order. */
	state?: StateRecord[];
}
export interface EventRecord {
	type: string;
	/** The declared target it was on; `null` when none was declared or known yet. */
	target: string | null;
	/** The named step whose interval it fell in; `null` for mount or an unnamed step. */
	step: string | null;
	composed: boolean;
	bubbles: boolean;
	trusted: boolean;
	/** A `CustomEvent`'s `detail`, with functions and nodes described rather than serialized. */
	detail: unknown;
}
export interface MountHandle {
	element: HTMLElement;
	ready?: Promise<void>;
	dispose?: () => void | Promise<void>;
}
export interface SpecimenDefinition {
	args?: Record<string, unknown>;
	render?: (
		args: Record<string, unknown>
	) => HTMLElement | MountHandle | Promise<HTMLElement | MountHandle>;
	targets?: Record<string, Target>;
	scenario?: ScenarioStep[];
	ready?: () => void | Promise<void>;
	dispose?: () => void | Promise<void>;
	a11y?: NativeAccessibility;
	events?: EventDeclaration[];
	/** What this specimen's expectations prove, for coverage. */
	coverage?: CoverageClaim[];
	/** Pattern setup this specimen mounts, when it serves as a setup case for a pattern's gates. */
	patternSetup?: PatternSetupBinding;
	/** Declared context limits for this implementation of a pattern. */
	contexts?: ImplementationContexts;
}
export interface SpecimenModule {
	default?: {
		component?: string;
		args?: Record<string, unknown>;
		render?: SpecimenDefinition['render'];
	};
	[name: string]: unknown;
}
export type {
	CheckpointsRequest,
	CheckpointsRun,
	JobBeforeAction,
	JobCapturePoint,
	JobCaptureSelection,
	JobCaptureStatus,
	JobCaptureSummary,
	JobConfig,
	JobCreateRequest,
	JobCreateResult,
	JobPin,
	JobRun,
	JobRunRequest,
	JobScenario,
	JobScenarioStep,
	JobSource,
	JobSourceContext,
	JobStepCaptureSummary,
	JobStepResult,
	PinnedBaseline,
	ResolvedJobCapture,
} from './job-types.js';

export type * from './page-check-types.js';
export type * from './panel-types.js';
export type * from './pattern-fork-types.js';
export type * from './pattern-save-types.js';

import type { JobConfig, JobScenario, JobSource, ResolvedJobCapture } from './job-types.js';
import type { PanelConfig } from './panel-types.js';
import type { RegionExtract, RegionExtractRequest } from './pattern-save-types.js';
/** High-level specimen list kind filter and entry classification. */
export type SpecimenListKind = 'job' | 'component' | 'story' | 'native' | 'gate';
export interface SpecimenListFilter {
	kind?: SpecimenListKind;
	/** Filter to entries associated with this custom element tag. */
	component?: string;
	/** Filter to gate cases or setup cases for a pattern (`<pattern>` or `<library>/<pattern>`). */
	pattern?: string;
	/** Case-insensitive substring match against `id` and `title`. */
	match?: string;
	/** Maximum entries returned per page (integer 1..500). */
	limit?: number;
	/** Cursor from a previous page's `next`. */
	after?: string;
}
export interface SpecimenEntry {
	id: string;
	title: string;
	/** A native entry's module, relative to the configuration file; a story's import path. */
	module: string;
	exportName: string;
	/** Classified kind when listed (`'gate'`, `'job'`, `'story'`, `'native'`, or `'component'`). */
	kind?: SpecimenListKind;
	component?: string;
	/** Present on retained stories discovered in CSF compatibility mode. */
	story?: StoryIdentity;
	/** Present on job specimens driven by a scenario file and job runner plugin. */
	job?: JobConfig;
	/** The themes it is meant for, when it declares a limit; absent when it follows the theme. */
	themes?: ThemeSupport;
	/** Pattern setup this entry mounts, when bound to a pattern's gates. */
	patternSetup?: PatternSetupBinding;
	/** Pattern metadata attached when listed (setup cases and synthesized gate cases). */
	pattern?: SpecimenListPatternMeta;
	/** Declared context limits for this implementation of a pattern. */
	contexts?: ImplementationContexts;
	/** Sent with a render, not discovered: properties to read live on each tag, for coverage. */
	observe?: Record<string, string[]>;
	/**
	 * Sent with a render, not discovered: each tag's declared state, so that a play's `person` and
	 * `script` windows record the events it watches and the form entries of its control.
	 */
	state?: Record<string, StateWatch>;
	/** Sent with a render, not discovered: markup the page mounts after loading the module. */
	remount?: string;
	/** Sent with a render, not discovered: the region `specimen-pattern-save` extracts at capture. */
	extract?: RegionExtractRequest;
	/**
	 * Sent with a render, not discovered: mount `remount` alone, as a saved copy, in a plain `div`
	 * with no ancestor a page gave it, letting an element nothing defines stay undefined.
	 */
	isolated?: boolean;
}
/** What Storybook's index gives a retained story, and what discovery could not read. */
export interface StoryIdentity {
	name: string;
	tags: string[];
	/** Whether the story or its meta has a play function; `unknown` when not readable statically. */
	play: 'present' | 'absent' | 'unknown';
	/** Fields whose values are only known when the module runs. */
	unresolved: { level: 'meta' | 'story'; field: string; reason: string }[];
	/** Annotation fields each level sets; `*` when a level may set fields that cannot be read. */
	annotations: { meta: string[]; story: string[] };
}
/** Storybook's stories specifier: files matching `files` under `directory`. */
export interface StoriesSpecifier {
	directory: string;
	files?: string;
	titlePrefix?: string;
}
export interface BenchConfig {
	/** Native specimens. */
	specimens?: SpecimenEntry[];
	/** CSF compatibility mode: retained story files, as Storybook's `stories` names them. */
	stories?: (string | StoriesSpecifier)[];
	/** The project annotations module (Storybook's preview), relative to the configuration. */
	preview?: string;
	/**
	 * Directories served at the page's origin, as Storybook's `staticDirs`: a path served at
	 * `/`, or `from` served at `to`. Relative to the configuration, and inside the root.
	 */
	staticDirs?: (string | { from: string; to: string })[];
	/**
	 * What a rendered page may reach. By default only the bench's own origin, with `data:` and
	 * `blob:` URLs: every other request, loopback included, is refused. `allow` lists further
	 * `http` or `https` origins, such as `https://fonts.example.com`. Each admits its scheme,
	 * host and effective port alone (`:443` here), WebSockets to it included. A host starting
	 * with `.` and wildcards are refused.
	 */
	network?: { allow?: string[] };
	/**
	 * Which retained stories run, as the Storybook Vitest addon's `tags` option selects them:
	 * `include` defaults to `['test']`; `skip` reports a story skipped without running it.
	 */
	test?: {
		include?: string[];
		exclude?: string[];
		skip?: string[];
		/** Stories a suite runs at once, unless its request says otherwise. */
		workers?: number;
		/** A retained story's deadline, as Vitest's `testTimeout`. Defaults to 15,000 ms, as Vitest's. */
		timeoutMs?: number;
		/**
		 * Check each run story a second time once it has settled, after the check Storybook's
		 * timing gives it: its elements defined, fonts loaded, two frames drawn and transitions and
		 * animations given up to a second to end. A violation there fails the story, as
		 * `settled-a11y`. Off by default, so runs agree with Storybook.
		 */
		settledAccessibility?: boolean;
	};
	/** Recorded performance baselines, relative to the configuration and inside the root. */
	profile?: { baselines?: string };
	coverage?: { waivers?: CoverageWaivers };
	/** Plugin modules, relative to the configuration: each default-exports a plugin or an array of them. */
	plugins?: string[];
	/** The custom elements manifest core reads component schemas from, relative to the configuration. */
	manifest?: string;
	/**
	 * Guide files, as patterns relative to the configuration: `*`, `**`, `?` and `{a,b}`. Each file
	 * states one component's guidance or a set of shared rules. Needs `manifest`.
	 */
	guides?: string[];
	/**
	 * Guide source modules, relative to the configuration and inside the root: each default-exports
	 * a guide source or an array of them, which Node runs to add shared rules. Needs `manifest`.
	 */
	guideSources?: string[];
	/**
	 * Job source modules, relative to the configuration and inside the root: each default-exports
	 * a `JobSource` (or array) that parses job scenario files in Node without coupling Specimen to AFD.
	 */
	jobSources?: string[];
	/**
	 * Globs finding local pattern files, relative to the configuration file.
	 * Uses the same glob dialect as `guides` (`*`, whole-segment `**`, `?`, `{a,b}`).
	 * Defaults to `['specimens/patterns/*\/pattern.json']` when omitted and the directory exists.
	 */
	patterns?: string[];
	/**
	 * External libraries whose patterns and gates this project may claim and run locally
	 * with no network call: relative paths to pack root directories, or npm package specifiers
	 * whose `package.json` exports `./pack`.
	 */
	patternSources?: string[];
	/** Pinned AFD default pattern library version (e.g. `'afd-defaults@1.0.0'`). */
	defaults?: string;
	/** Path to the product's AFD command manifest JSON, relative to the configuration file. */
	commandManifest?: string;
	/** Maps upstream `<library>/<pattern>` keys to local override `<localLibrary>/<pattern>` targets. */
	patternBindings?: Record<string, string>;
	/** What `specimen pack` builds: one library's component pack. Needs `manifest`, or `patterns` with `dependencies`/`localElements`. */
	pack?: PackConfig;
	/** Optional modality-enforced persona walk panel configuration (Phase C1). */
	panel?: PanelConfig;
	/** The story contract's options. */
	contract?: {
		/**
		 * `component-state@1`'s severity: `default` for every component (`"warning"` unless set),
		 * and the tags held at `"error"` whatever the default.
		 */
		state?: { default?: 'warning' | 'error'; error?: string[] };
	};
}
export interface ValidationIssue {
	/** `deferred`: only the module, run, can settle it. */
	severity: 'error' | 'warning' | 'deferred';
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
	/** `static`: read without running any story module. */
	scope: 'static';
	checked: number;
	issues: ValidationIssue[];
}
export interface ValidationTarget {
	id?: string;
	/** An import path such as `./src/button.stories.ts`, or a path relative to the root. */
	file?: string;
}
export interface BenchOptions {
	root: string;
	/** Process isolation releases runtime caches on close at the cost of cold-start CPU. */
	runtimeIsolation?: 'in-process' | 'process';
	/** Receives phase and case progress during pack operations. */
	onPackProgress?: (message: string) => void;
	configFile?: string;
	executablePath?: string;
	/** Programmatic Node-side job scenario sources (combined with any `jobSources` in config). */
	jobSources?: JobSource[];
}
export interface CaptureRequest {
	id: string;
	context?: Partial<SpecimenContext>;
	checkpoint?: string;
	/** Saved capture set id (`set-<12hex>`) or local label to read a kept observation from without re-rendering. */
	set?: string;
	screenshot?: string;
	timeoutMs?: number;
}
/** The codemod's request: which story files, and whether to write the proposals. */
export interface MigrateRequest {
	/** Import paths, such as `./src/button.stories.ts`; every discovered story file when absent. */
	files?: string[];
	/** Write the proposed edits. The default is a preview that writes nothing. */
	apply?: boolean;
	/** Switch helper and type imports to Specimen's own, where it has every name, and name no components. */
	helpers?: boolean;
}
/** The codemod's file-by-file report. */
export interface MigrationReport {
	mode: 'preview' | 'apply';
	files: {
		importPath: string;
		component: {
			status: 'present' | 'proposed' | 'manual';
			tag?: string;
			reason: string;
			candidates: string[];
		};
		/** Meta fields kept exactly as written. */
		retained: string[];
		imports: {
			source: string;
			names: string[];
			typeOnly: boolean;
			/** Specimen's module with every name this imports, when there is one. */
			native?: string;
			reason: string;
		}[];
		manual: string[];
		diff?: string;
		applied: boolean;
	}[];
	problems: string[];
	summary: { files: number; present: number; proposed: number; manual: number; applied: number };
}
/** Inspection takes an id and, optionally, the context a render would request. */
export type InspectRequest = Pick<CaptureRequest, 'id' | 'context' | 'timeoutMs'>;
/** What inspection reports about one specimen or retained story, before any capture. */
export interface InspectResult {
	id: string;
	/** The component the entry describes, when it names one. */
	component: string | null;
	/** Core's schema enriched by the plugins; `null` when no source describes the component. */
	schema: ComponentSchema | null;
	/** The resolved args, with functions and nodes described rather than serialized. */
	args: Record<string, unknown>;
	/** The context a render would use. */
	context: SpecimenContext;
	/** A retained story's composed annotations. */
	story?: {
		name: string;
		tags: string[];
		globals: Record<string, unknown>;
		parameters: Record<string, unknown>;
		play: boolean;
		decorators: number;
		render: 'story' | 'meta' | 'project' | 'default';
		unsupported: string[];
		/** What the preview itself sets `parameters.a11y.test` to, whatever this story does. */
		projectPolicy: string | null;
	};
	/** Requested context that the entry does not get, and other limits of what was resolved. */
	limitations: string[];
	/** The plugins installed, by id, with the runners and themes they register. */
	plugins: { id: string; runners: string[]; themes: string[]; tokens: string | null }[];
}
/** Which stories in a suite keep their capture. A capture costs more than some stories' runs. */
export type SuiteCapture = 'all' | 'failed' | 'none';
/** The retained stories or synthesized gate cases to run; every condition given must hold. */
export interface SuiteFilter {
	ids?: string[];
	/** An import path such as `./src/button.stories.ts`, or a path relative to the root. */
	file?: string;
	/** Any of these index tags. */
	tags?: string[];
	/** Text in the story's title and name, in any case. */
	match?: string;
	/** Filter by case kind (`story`, `native`, or `gate`). */
	kind?: ('story' | 'native' | 'gate')[];
	/** Filter to gate cases or setup cases for a pattern (`<pattern>` or `<library>/<pattern>`). */
	pattern?: string;
}
/** Obligations deliberately not required, versioned so a report can say which set it applied. */
export interface CoverageWaivers {
	version: string;
	entries: { component: string; obligation: string; reason: string }[];
}
export interface SuggestRequest {
	/** Custom element tag; optional when `pattern` and non-empty `gaps` are given. */
	component?: string;
	/** Pattern id (`<pattern>` or `<library>/<pattern>`) for proposing pattern setup cases. */
	pattern?: string;
	/** Obligation ids to propose for; defaults to what a coverage run leaves unverified. */
	gaps?: string[];
	workers?: number;
	timeoutMs?: number;
}
export interface SuggestRun {
	component?: string;
	/** Always: a proposal is not evidence until it has been run and corrected. */
	status: 'unverified';
	/** Where the module could go, relative to the manifest, beside the component. */
	file: string;
	/** The proposed native specimens, as a TypeScript module. */
	source: string;
	/** Configuration entries for those specimens. */
	entries: {
		id: string;
		title: string;
		module: string;
		exportName: string;
		component?: string;
		patternSetup?: PatternSetupBinding;
	}[];
	suggestions: {
		obligation: string;
		exportName: string;
		/** What it assumes, or what to replace. */
		note?: string;
		/** It fails until someone replaces its expectation. */
		placeholder?: boolean;
	}[];
	/** Obligations with no proposal, and why. */
	skipped: { obligation: string; reason: string }[];
	elapsedMs: number;
}
export interface ContractRequest {
	/** One component: runs its own story file. */
	component?: string;
	filter?: SuiteFilter;
	timeoutMs?: number;
	workers?: number;
	/**
	 * Keep a first pass for the pack in the bench, from this run's own story renders, so that
	 * `packCheck` or `pack` with `reusePass` runs only its second pass. Each story is rendered once
	 * for both, observing the members either needs; every other case is captured as the pack's
	 * pass 1 would be. Needs a pack key and the whole contract (no component or filter).
	 */
	keepPackPass?: boolean;
}
export interface ContractFinding {
	/** The Fastbot rule this replaces, such as `MISSING_STATE_STORY`, or a `component-state@1` code. */
	code: string;
	severity: 'error' | 'warning';
	message: string;
	suggestion: string;
	component?: string;
	file?: string;
	attribute?: string;
	/** A `component-state@1` finding's declared property. */
	property?: string;
	/** The story whose play showed a `component-state@1` finding. */
	story?: string;
}
export interface ContractRun {
	/**
	 * The rule sets applied, by version: `fastbot-parity@1`, then `component-state@1` when the
	 * project has guides, where components declare their state.
	 */
	rules: string[];
	/** No error, and no case failed. */
	valid: boolean;
	findings: ContractFinding[];
	counts: { errors: number; warnings: number };
	stats: { components: number; storyFiles: number; scoped: boolean };
	cases: { total: number; passed: number; failed: { id: string; message: string }[] };
	workers: number;
	/** With `keepPackPass`: whether the bench kept a pack pass, and over how many cases. */
	packPass?: { kept: boolean; reason: string; cases: number };
	elapsedMs: number;
}
export type CoverageObligations = 'schema-partitions@1' | 'jobs@1';
export interface CoverageRequest {
	/** One component's tag; defaults to every component the schemas describe. */
	component?: string;
	/** Filter `patterns@1` coverage to a pattern (`<pattern>` or `<library>/<pattern>`). */
	pattern?: string;
	filter?: SuiteFilter;
	/** Obligation set to evaluate; defaults to `'schema-partitions@1'`. */
	obligations?: CoverageObligations;
	/** Capture set id (`set-<12hex>`) or local label holding job captures when `obligations` is `'jobs@1'`. */
	captures?: string;
	timeoutMs?: number;
	workers?: number;
}
export interface JobCoverageReach {
	/** Capture key (`<id>/<step>`). */
	key: string;
	/** Capture checkpoint name. */
	name: string;
	/** 1-based scenario step number. */
	step: number;
}
export interface JobComponentCoverage {
	reachedBy: JobCoverageReach[];
	unreached: string[];
	/** Present when no job capture in the set renders this component. */
	reason?: string;
}
/** `verified`: a claim's check ran and held. `authored`: only a person says so. */
export type GuideLevel = 'verified' | 'authored';
export interface GuideStatementCoverage {
	/** The obligation: `guide:` and the statement's id. */
	id: string;
	/** `usage` or `a11y` of one component's guide, or a shared `rule`. */
	kind: 'usage' | 'a11y' | 'rule';
	/** The component, for a component's statement. */
	tag?: string;
	file: string;
	level: GuideLevel;
	/** The first few claims that verified it; `evidenceCount` is how many did. */
	evidence: { specimen: string; checkpoint: string; target: string; expectations: string[] }[];
	evidenceCount: number;
}
export interface GuideCoverage {
	obligations: string;
	/** Whether there is a statement, every statement is verified and no guide claim is invalid. */
	complete: boolean;
	statements: GuideStatementCoverage[];
	counts: Record<GuideLevel, number>;
	invalidClaims: { specimen: string; target: string; obligation: string; reason: string }[];
}
export interface CoverageRun {
	/** The obligations required, by version. */
	obligations: string;
	/** Whether every required obligation is verified. */
	complete: boolean;
	components: ComponentCoverage[];
	counts: Record<CoverageLevel, number>;
	/** Obligations a waiver covers, whatever their level. */
	waived: number;
	waivers: {
		version: string | null;
		/** Entries matching no obligation, such as after a component changed. */
		unused: CoverageWaivers['entries'];
	};
	/** Claims the run could not honor. Any of these keeps a run from being complete. */
	invalidClaims: { specimen: string; target: string; obligation: string; reason: string }[];
	/**
	 * The guide statements' own obligation set, `guides@1`, when the project has guides or a case
	 * claims one. It never changes the fields above.
	 */
	guides?: GuideCoverage;
	/**
	 * Pattern keep statements' own obligation set, `patterns@1`, when patterns or pattern setups are
	 * configured. It never changes `schema-partitions@1` or `guides@1`.
	 */
	patterns?: PatternCoverage;
	/** What the evidence came from: only cases that passed count. */
	cases: {
		total: number;
		passed: number;
		failed: { id: string; message: string }[];
		skipped: number;
	};
	workers: number;
	elapsedMs: number;
}
export interface SuiteRequest {
	filter?: SuiteFilter;
	context?: Partial<SpecimenContext>;
	timeoutMs?: number;
	/** Stories run at once; defaults to `test.workers` in the configuration, then 2. */
	workers?: number;
	/** Retry failures once, one at a time, when no more than `flakeCap` stories failed. */
	retry?: boolean;
	flakeCap?: number;
	/** Defaults to `failed`. */
	capture?: SuiteCapture;
}
export interface SuiteStory {
	id: string;
	/** Relative to the root, without a leading `./`. */
	file: string;
	title: string;
	name: string;
	/** The story's key in a consumer's flake records, as the incumbent's runner writes it. */
	flakeId: string;
	/** `flaky`: failed, then passed on its retry. `out-of-context`: gate outside declared contexts. */
	status: StoryOutcome['status'] | 'flaky' | 'out-of-context';
	/** One outcome per attempt, the first run's first. */
	attempts: Array<StoryOutcome | GateOutcome>;
	/** The last attempt's capture, as `capture` selects. */
	observation: Observation | null;
}
export interface SuiteRun {
	outcome: 'passed' | 'passed-with-flake' | 'failed' | 'failed-after-retry';
	counts: {
		total: number;
		passed: number;
		failed: number;
		flaky: number;
		skipped: number;
		excluded: number;
		outOfContext: number;
	};
	retry: { ran: boolean; reason?: string };
	stories: SuiteStory[];
	workers: number;
	elapsedMs: number;
	/** A bundled source changed during the run; the stories ran against the sources at its start. */
	sourcesChanged: boolean;
}
/** A retained story's or synthesized gate's run request, always at the after-run checkpoint. */
export type RunRequest = Omit<CaptureRequest, 'checkpoint' | 'set'> & {
	/** Which capture to keep: defaults to `'none'` for synthesized gate cases and `'all'` for retained stories. */
	capture?: SuiteCapture;
};
export interface StoryRun {
	id: string;
	outcome: StoryOutcome;
	/** The capture after the run; `null` when the story did not render. */
	observation: Observation | null;
}
export interface Completeness {
	status: 'complete' | 'partial' | 'unsupported' | 'not-requested';
	scope: string;
	reasons: string[];
}
/** Structured ARIA states reported by Chromium's `Accessibility.getFullAXTree` (capture 0.10). */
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
	box: { x: number; y: number; width: number; height: number };
	scroll: { width: number; height: number; clientWidth: number; clientHeight: number };
	styles: Record<string, string>;
	state: Record<string, string | number | boolean | null>;
	/**
	 * The element's computed role, accessible name, and non-default ARIA states from Chromium's
	 * accessibility tree, when it is accessible: a role set through `ElementInternals` included;
	 * an ignored element, or one whose role is generic, none or presentation, has none, and so
	 * does the mount root. When the page changed between its capture and the tree's, no element
	 * has one. Only the native host reads it.
	 */
	accessibility?: { role: string; name: string; states?: ElementAccessibilityStates };
}
export interface BrowserObservation {
	dom: string;
	elements: ElementObservation[];
	limitations: string[];
	events: { declared: EventDeclaration[]; history: EventRecord[]; unresolved: string[] };
	/** What the specimen document observes, compared with the requested context at capture. */
	viewport: {
		width: number;
		height: number;
		media: boolean;
		colorScheme: 'light' | 'dark';
		contrast: 'more' | 'less' | 'custom' | 'no-preference';
		reducedMotion: 'reduce' | 'no-preference';
		language: string;
		devicePixelRatio: number;
	};
	/** The readiness the page applied, ending with how it came out. */
	ready: { steps: string[]; outcome: 'ready' | 'elements-undefined' };
	/** The plugins installed, with the version each declares. */
	plugins: { id: string; version: string | null }[];
	resources: CaptureResources;
	evidence: EvidenceChannel;
	/** The region a render's `extract` asked for, when it asked. */
	region?: RegionExtract;
}
/** What the page loaded beyond the bench's own files, whose digests are in `source.digest`. */
export interface CaptureResources {
	/** Each font face the document knows, and how it ended up. */
	fonts: { family: string; weight: string; style: string; status: string }[];
	/** Each URL on another origin the page asked for; status 0 when it failed or did not say. */
	remote: { url: string; status: number }[];
}
/** What a capture records of its context: the one resolved, and what the document made of it. */
export interface RecordedContext extends SpecimenContext {
	/** The device pixel ratio requested; the bench fixes 1. */
	pixelRatio: number;
	observed: BrowserObservation['viewport'];
	resources: CaptureResources;
}
export interface CaptureCheckpoint {
	name: string;
	/** How the page got there: nothing, the host's real input, or a retained story's play. */
	actionMode: 'none' | 'real-input' | 'play';
	ready: BrowserObservation['ready'] & { deadlineMs: number };
	/** What each case starts from. Fixtures are the files the page loaded: `source.digest`. */
	baseline: {
		clock: 'real' | { pinned: string };
		random: { source: 'seeded'; seed: number };
		storage: 'empty';
	};
}
/** Job provenance attached to observations captured during a job run. */
export interface CaptureManifestJob {
	name: string;
	step: number;
	description: string;
}
export interface CaptureManifest {
	captureVersion: string;
	normalizationVersion: string;
	specimenId: string;
	capturedUtc: string;
	bench: { name: string; version: string; plugins: BrowserObservation['plugins'] };
	/** What drove the page, and the context axes it emulates rather than only requests. */
	driver: { name: 'host'; emulates: string[] };
	checkpoint: CaptureCheckpoint;
	source: { revision: string | null; digest: string; dirty: boolean | null };
	dependencies: string;
	/** `build` is a digest of the executable's path, when one other than the bundled build ran. */
	browser: { name: string; version: string; platform: string; build: string | null };
	context: RecordedContext;
	/** Present on observations captured by a job run. */
	job?: CaptureManifestJob;
	/** Content-addressed capture set id (`set-<12hex>`) when stored in a set. */
	set?: string;
}
export interface Observation {
	manifest: CaptureManifest;
	channels: {
		dom: { raw: string; normalized: string };
		a11y: { snapshot: string; axe: 'not-run' | AxeOutcome };
		events: { declared: EventDeclaration[]; history: EventRecord[] };
		/** The expectations that held, the claims made of them and the commands run. */
		evidence: EvidenceChannel;
		elements: ElementObservation[];
		console: { errors: string[]; warnings: string[] };
		visual: { path: string | null };
	};
	completeness: Record<
		'dom' | 'a11y' | 'layout' | 'styles' | 'tokens' | 'events' | 'visual',
		Completeness
	>;
}
export interface ChannelDifference {
	channel: 'dom' | 'a11y' | 'layout' | 'styles' | 'state' | 'events';
	target?: string;
	property?: string;
	left: unknown;
	right: unknown;
}
export interface DiffOptions {
	allowContextDifferences?: (keyof SpecimenContext)[];
	requireVisual?: boolean;
}
export interface ObservationDiff {
	status: 'changed' | 'no-change-observed' | 'insufficient-evidence';
	differences: ChannelDifference[];
	limitations: string[];
}
/** What kind of specimen entry a capture filter can select or skip. */
export type CaptureEntryKind = 'component' | 'story' | 'job' | 'gate';
/** Filter for `specimen-capture`: extends `SuiteFilter` with optional entry kinds. */
export interface CaptureFilter extends Omit<SuiteFilter, 'kind' | 'pattern'> {
	kind?: CaptureEntryKind[];
}
/** Capture many specimens into a content-addressed capture set under `.specimen/sets/`. */
export interface CaptureSetRequest {
	ids?: string[];
	filter?: CaptureFilter;
	context?: Partial<SpecimenContext>;
	/** Defaults to `mount`. */
	checkpoint?: string;
	/** Local pointer name (such as `main` or `branch`) updated to point to the resulting set id. */
	label?: string;
	/** Run axe accessibility checks on each capture; defaults to `true`. */
	axe?: boolean;
	timeoutMs?: number;
	workers?: number;
}
/** Address one saved capture in a capture set by set id or local label plus capture key. */
export interface CaptureRef {
	set: string;
	id: string;
}
/** One side of `specimen-diff`: a raw observation or a reference into a saved capture set. */
export type DiffSide = Observation | CaptureRef;
export interface DiffRequest extends DiffOptions {
	left: DiffSide;
	right: DiffSide;
}
/** Compact axe summary stored per capture in a set manifest. */
export interface CaptureSetEntryAxe {
	status: AxeOutcome['status'];
	violations: string[];
	incomplete: number;
	incompleteChecks: { id: string; help: string; targets: string[] }[];
}
/** One entry recorded inside a saved capture set manifest. */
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
/** Revision observation recorded beside a content-addressed set. */
export interface CaptureSetRevision {
	revision: string | null;
	dirty: boolean | null;
	capturedUtc: string;
}
/** On-disk manifest stored at `.specimen/sets/<setId>/manifest.json`. */
export interface CaptureSetManifest {
	version: 1;
	set: string;
	kind: 'capture' | 'compare' | 'job';
	createdUtc: string;
	context: SpecimenContext;
	checkpoint: {
		name: string;
		actionMode: CaptureCheckpoint['actionMode'];
		baseline: CaptureCheckpoint['baseline'];
	};
	browser: { name: string; version: string } | null;
	captureVersion: string;
	normalizationVersion: string;
	axe: boolean;
	revision: string | null;
	dirty: boolean | null;
	revisions: CaptureSetRevision[];
	captures: Record<string, CaptureSetEntry>;
}
/** Compact response returned by `specimen-capture`: ids and counts only, never observations. */
export interface CaptureSetRun {
	set: string;
	label: string | null;
	revision: string | null;
	dirty: boolean | null;
	counts: {
		captured: number;
		unavailable: number;
		axe: { passed: number; failed: number; incomplete: number };
	};
	unavailable: { id: string; reason: string }[];
	skipped: {
		jobs: number;
		gates: number;
		next?: 'specimen-job-run';
		gatesNext?: 'specimen-run';
		reason?: string;
	};
}
/** Capture 2 to 8 variant specimens under one context and checkpoint and diff each against the first. */
export interface CompareRequest {
	ids: string[];
	context?: Partial<SpecimenContext>;
	/** Defaults to `mount`. */
	checkpoint?: string;
	timeoutMs?: number;
	workers?: number;
}
/** Compact capture summary for one variant in a `specimen-compare` result. */
export interface CompareCapture {
	id: string;
	status: 'captured' | 'unavailable';
	axe: AxeOutcome['status'];
	violations: string[];
	screenshot: string | null;
	reason?: string;
}
/** Structured difference summary comparing one variant against the first variant. */
export interface CompareDifference {
	id: string;
	against: string;
	status: ObservationDiff['status'];
	channels: ChannelDifference['channel'][];
}
/** Compact response returned by `specimen-compare`: captures, difference channels, and compare page link (never observations). */
export interface CompareRun {
	set: string;
	context: SpecimenContext;
	checkpoint: string;
	captures: CompareCapture[];
	differences: CompareDifference[];
	page: string;
}
/** Variant metadata persisted in `.specimen/sets/<setId>/compare.json` for `compare.html`. */
export interface ComparePageCapture {
	id: string;
	title?: string;
	status: 'captured' | 'unavailable';
	axe: AxeOutcome['status'];
	violations: string[];
	incompleteChecks: { id: string; help: string; targets: string[] }[];
	screenshot: string | null;
	reason?: string;
}
/** Structured difference details persisted in `.specimen/sets/<setId>/compare.json` for `compare.html`. */
export interface ComparePageDifference {
	id: string;
	against: string;
	status: ObservationDiff['status'];
	channels: ChannelDifference['channel'][];
	items: ChannelDifference[];
	limitations: string[];
}
/** Compact comparison payload rendered by `compare.html?set=<setId>` (contains no observations). */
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
export * from './decision-types.js';
/** One axe rule's finding: a violation, or a check it could not complete. */
export interface AxeFinding {
	id: string;
	impact: string | null;
	help: string;
	targets: string[];
	/** Axe's explanation for each target, such as the contrast it measured. */
	details: string[];
}
/** A native exception and what it excused in this check; none means it may be stale. */
export interface AxeException {
	rule: string;
	target: string;
	reason: string;
	matched: string[];
}
export interface AxeOutcome {
	/** `warning`: violations under `parameters.a11y.test: 'todo'`. */
	status: 'passed' | 'warning' | 'failed' | 'not-run';
	policy: 'error' | 'todo' | 'off' | 'disabled' | 'manual';
	reason?: string;
	violations: AxeFinding[];
	incomplete: number;
	/** What axe could not decide and a person must, such as contrast over an image. */
	incompleteChecks: AxeFinding[];
	exceptions: AxeException[];
	engine?: string;
}
/** A native specimen's accessibility policy. Every exclusion names why and, for a rule, where. */
export interface NativeAccessibility {
	disabled?: { reason: string };
	/** Excuses `rule` on `target`, a CSS selector, and everything inside it. */
	exceptions?: { rule: string; target: string; reason: string }[];
}
/** Check one entry by `id`, those a `filter` selects, or recorded axe results from a capture `set` without replaying. */
export interface A11yRequest {
	id?: string;
	filter?: SuiteFilter;
	/** Saved capture set id (`set-<12hex>`) or local label; reads recorded axe results without launching a browser or replaying steps. */
	set?: string;
	/** Defaults to `after-run`: a native scenario's end, or a story's play. */
	checkpoint?: string;
	context?: Partial<SpecimenContext>;
	timeoutMs?: number;
	workers?: number;
}
export interface A11yReportJob {
	name: string;
	step: number;
	description?: string;
}
export interface A11yReport extends AxeOutcome {
	id: string;
	checkpoint: string;
	/** Present when reporting a job capture read from a capture set. */
	job?: A11yReportJob;
	/** What stopped the run before the check: a story's play, or a render. */
	failures: { category: 'render' | 'play'; message: string }[];
}
export interface A11yRun {
	reports: A11yReport[];
	counts: { total: number; passed: number; warning: number; failed: number; notRun: number };
	workers: number;
	elapsedMs: number;
}
export interface MetricSummary {
	min: number;
	median: number;
	max: number;
}
/** One run's measurements at its checkpoint, in a fresh browser context. */
export interface ProfileSample {
	/** `null` when nothing painted in time, such as an empty render. */
	firstContentfulPaintMs: number | null;
	domContentLoadedMs: number;
	loadMs: number;
	/** Navigation start to the checkpoint. */
	readyMs: number;
	/** How long the capture at the checkpoint took. */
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
	paints: { firstContentfulPaintMs: MetricSummary | null };
	timings: {
		domContentLoadedMs: MetricSummary | null;
		loadMs: MetricSummary | null;
		readyMs: MetricSummary | null;
		captureMs: MetricSummary | null;
	};
	dom: {
		totalElements: MetricSummary | null;
		customElements: MetricSummary | null;
		shadowHosts: MetricSummary | null;
	};
	resources: { requestCount: MetricSummary | null; transferSizeBytes: MetricSummary | null };
	memory: { usedJSHeapSizeBytes: MetricSummary | null };
	console: { errorCount: number; warningCount: number };
}
export interface ProfileFlag {
	code: string;
	severity: 'warning' | 'high';
	message: string;
}
export interface ProfileFinding {
	code: string;
	metric: string;
	current: number;
	allowed: number;
	message: string;
}
/** A baselines file's entry. A record from another tool has no `runner`. */
export interface ProfileBaseline {
	storyId?: string;
	runner?: string;
	baseUrl?: string;
	viewport: string;
	checkpoint?: string;
	browser?: string;
	runs: number;
	capturedAt: string;
	source?: { revision: string | null; dirty: boolean | null };
	summary: {
		[Section in keyof ProfileSummary]?: Partial<ProfileSummary[Section]>;
	};
	budgets: {
		firstContentfulPaintMs?: number | null;
		totalElements?: number | null;
		requestCount?: number | null;
		transferSizeBytes?: number | null;
		usedJSHeapSizeBytes?: number | null;
		consoleErrorCount?: number | null;
		consoleWarningCount?: number | null;
	};
	notes: string[];
}
export interface ProfileBaselines {
	version?: string;
	description?: string;
	stories: Record<string, ProfileBaseline>;
}
export interface ProfileComparison {
	/** `not-comparable`: the baseline does not describe this measurement; see `reason`. */
	status: 'passed' | 'warnings' | 'failed' | 'not-comparable';
	reason?: string;
	baseline: { capturedAt: string; runs: number; runner: string | null };
	errors: ProfileFinding[];
	warnings: ProfileFinding[];
}
/** Profile one entry by `id`, or those a `filter` selects; neither profiles what has a baseline. */
export interface ProfileRequest {
	id?: string;
	filter?: SuiteFilter;
	/** Runs per entry, 1 to 7. Each is a fresh browser context, one at a time. */
	runs?: number;
	/** Defaults to `mount`, the ready checkpoint. */
	checkpoint?: string;
	context?: Partial<SpecimenContext>;
	timeoutMs?: number;
}
export interface BaselineRequest extends ProfileRequest {
	notes?: string[];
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
	provenance: {
		runner: string;
		capturedAt: string;
		source: { revision: string | null; dirty: boolean | null } | null;
	};
	/** A run that failed; the report then has no summary. */
	error?: string;
}
export interface ProfileRun {
	reports: ProfileReport[];
	counts: {
		total: number;
		passed: number;
		warnings: number;
		failed: number;
		notComparable: number;
		noBaseline: number;
		errored: number;
	};
	/** Recorded baselines that name no current entry, such as after a story was renamed. */
	orphanedBaselines: string[];
	elapsedMs: number;
}
/** One value per axis gives a cell; a cell is every axis's combination. */
export interface MatrixAxes {
	theme?: string[];
	viewport?: { width: number; height: number }[];
	container?: { width: number; height?: number }[];
	locale?: string[];
	reducedMotion?: ('reduce' | 'no-preference')[];
	motion?: ('natural' | 'settled')[];
}
export interface MatrixRequest {
	id: string;
	axes: MatrixAxes;
	checkpoint?: string;
	/** What every cell shares. An axis takes precedence over it. */
	context?: Partial<SpecimenContext>;
	timeoutMs?: number;
	workers?: number;
	/** Keep each cell's observation. A capture is large, so the default keeps only the diff. */
	observations?: boolean;
}
export interface MatrixCell {
	/** This cell's value on each axis. */
	context: Partial<SpecimenContext>;
	/** `unavailable`: no capture could be made for this cell, and `reason` says why. */
	status: 'captured' | 'unavailable';
	reason?: string;
	/** Compared with the first captured cell; `null` for that cell, or one with no capture. */
	diff: {
		status: ObservationDiff['status'];
		channels: string[];
		differences: number;
		limitations: string[];
	} | null;
	observation?: Observation;
}
export interface MatrixRun {
	id: string;
	checkpoint: string;
	axes: string[];
	cells: MatrixCell[];
	counts: {
		total: number;
		captured: number;
		unavailable: number;
		changed: number;
		unchanged: number;
		insufficient: number;
	};
	elapsedMs: number;
}
/**
 * Render each entry in every theme and compare the frames, to find what does not follow the
 * theme. One entry by `id`, or those a `filter` selects; neither checks them all.
 */
export interface ThemesRequest {
	id?: string;
	filter?: SuiteFilter;
	/** Two or more themes to compare; defaults to all three. */
	themes?: SpecimenTheme[];
	/** Defaults to `mount`. */
	checkpoint?: string;
	/** What every render shares; its theme is ignored. Defaults to 1280 × 720 with reduced motion. */
	context?: Partial<SpecimenContext>;
	/** The share of pixels, 0 to 1, at or under which two frames count as the same. Defaults to 0.02. */
	threshold?: number;
	timeoutMs?: number;
	workers?: number;
}
/**
 * - `follows`: the frame changes with the theme.
 * - `declared`: the frame stays the same, or looks under a theme it does not support as under one
 *   it does, and the entry declares its themes.
 * - `pinned`: the frame stays the same because the story settles its own theme global.
 * - `undeclared`: the frame stays the same and nothing says so. A gate fails on these.
 * - `contradicted`: the entry declares a limit, but its frame changes with the theme.
 * - `unavailable`: a theme could not be rendered or compared; `reason` says why.
 */
export type ThemeStatus =
	| 'follows'
	| 'declared'
	| 'pinned'
	| 'undeclared'
	| 'contradicted'
	| 'unavailable';
export interface ThemeReport {
	id: string;
	title: string;
	component?: string;
	status: ThemeStatus;
	/** What the entry declares, if anything. */
	declared: ThemeSupport | null;
	/** Each theme compared, against the first. */
	frames: {
		theme: SpecimenTheme;
		/** The theme it rendered in: a story that sets its own theme global renders in that one. */
		rendered: SpecimenTheme | null;
		/** The share of pixels that differ from the first theme's frame, 0 to 1; `null` when not compared. */
		changed: number | null;
		reason?: string;
	}[];
	reason?: string;
}
export interface ThemesRun {
	themes: SpecimenTheme[];
	checkpoint: string;
	threshold: number;
	/** No entry is `undeclared`. */
	valid: boolean;
	reports: ThemeReport[];
	counts: Record<ThemeStatus, number> & { total: number };
	workers: number;
	elapsedMs: number;
}
/** What a retained story's run found: the play, then the accessibility check. */
export interface StoryOutcome {
	/** `excluded`: no test exists for the story under the include and exclude tags. */
	status: 'passed' | 'failed' | 'skipped' | 'excluded';
	play: 'ran' | 'none';
	/** `error`: an uncaught error or unhandled rejection between loading the story and its last check. */
	failures: { category: 'render' | 'play' | 'a11y' | 'settled-a11y' | 'error'; message: string }[];
	/** The check at Storybook's timing: after the play, before the next frame. */
	a11y: AxeOutcome;
	/** The settled check, under the same policy, when `test.settledAccessibility` asks for it. */
	settled?: AxeOutcome;
}
export interface BrowserRuntime {
	/**
	 * A retained story's render context, settled from its own annotations and the request;
	 * `null` for a native specimen, whose context the request already settles.
	 */
	resolve(
		entry: SpecimenEntry,
		requested: Partial<SpecimenContext>,
		defaults: SpecimenContext,
		options?: { check?: boolean; authoritative?: boolean }
	): Promise<{ context: SpecimenContext; limitations: string[] } | null>;
	/** Signal deadline cancellation to any running job driver or retained story before disposal. */
	cancel(): void;
	/** Pin `Date` and positive-delay timers to an ISO-8601 instant before any module loads. */
	pinClock(iso: string): Promise<void>;
	/** Advance a pinned clock deterministically by `ms` milliseconds. */
	advanceClock(ms: number): void;
	/** Run a registered browser-side `JobDriver` against the resolved target element. */
	runJob(
		element: Element,
		entry: SpecimenEntry,
		context: SpecimenContext,
		payload: {
			driver: string;
			targets: Record<string, Target>;
			scenario: JobScenario;
			capturePlan: ResolvedJobCapture[];
			bridgeToken: string;
		}
	): Promise<JobDriverResult>;
	mount(
		entry: SpecimenEntry,
		context: SpecimenContext
	): Promise<{
		targets: Record<string, Target>;
		scenario: ScenarioStep[];
		events: EventDeclaration[];
	}>;
	/** Check what is mounted, at this point: a retained story under its policy, or a specimen. */
	checkAccessibility(): Promise<AxeOutcome>;
	/** Install declared standard DOM event listeners for a portable pattern gate run. */
	installEvents(declared: EventDeclaration[]): void;
	/** A declared event target's element, once the host has resolved it. */
	bindEventTarget(name: string, element: Element): void;
	stepStarted(id: string | null): void;
	/** Hold an expectation; the host resolves an element expectation's target first. */
	expect(expectation: Expectation, element?: Element, detail?: unknown): Promise<void>;
	/** What a profile reads from the page at its checkpoint. */
	profileMetrics(): Promise<Record<string, number | null>>;
	/**
	 * Render a retained story, then run its play and accessibility check, with no task between;
	 * `settled` checks it again once it has settled.
	 */
	mountAndRun(
		entry: SpecimenEntry,
		context: SpecimenContext,
		options?: { settled?: boolean }
	): Promise<StoryOutcome>;
	/** Resolve an entry without rendering it: args, context and the component's enriched schema. */
	inspect(
		entry: SpecimenEntry,
		requested: Partial<SpecimenContext>,
		defaults: SpecimenContext,
		manifestSchema: ComponentSchema | null
	): Promise<InspectResult>;
	/** Run a command through a plugin's named runner. */
	command(element: Element, runner: string, name: string, input: unknown): Promise<unknown>;
	capture(): BrowserObservation;
	/** Elements under the mount root matching a selector target, across open shadow roots. */
	locate(selector: string): Element[];
	/** `normalizeDom` run in the page, so the caller's process does not parse captures. */
	normalize(html: string): Promise<string>;
	dispose(): Promise<void>;
}

declare global {
	interface Window {
		__specimen: BrowserRuntime;
	}
}
