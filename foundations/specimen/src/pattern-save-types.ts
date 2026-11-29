/**
 * Saved copies (`spec.md` §5, Patterns Slice 2): `specimen-pattern-save` requests and results,
 * and the committed copy source record `specimens/patterns/<pattern>/copies/<name>.json`.
 */
import type { ImplementationContexts, PatternStatus, PatternTarget } from './pattern-types.js';
import type { ElementObservation, SpecimenContext } from './types.js';

/** What `specimen-pattern-save` removed from a captured region, and so could not save. */
export type StrippedKind = 'script' | 'handler' | 'bound-data' | 'unmanifested-element';

export interface StrippedItem {
	kind: StrippedKind;
	count: number;
	detail?: string;
}

/** Where a saved copy was captured from, so `refreshStale` can capture it again. */
export interface CopyOrigin {
	id: string;
	checkpoint?: string;
	context?: Partial<SpecimenContext>;
	/** Durable portable target used for `refreshStale`; populated from `target` or `point.identity.roleName`. */
	target?: PatternTarget;
}

/** The committed copy source record beside `<name>.html` and `<name>.css` (`spec.md` §5.2). */
export interface CopySourceRecord {
	pattern: string;
	name: string;
	/** Completeness status determined by `specimen-pattern-save` (`'draft'` never enters the pack). */
	status: 'complete' | 'draft';
	/** Optional lifecycle status packed into `PackCopyRecord.status` (defaults to `'stable'`; PA-1). */
	lifecycle?: PatternStatus;
	/** Replacement copy name under the same pattern; allowed only when `lifecycle === 'deprecated'` (PA-1). */
	replacedBy?: string;
	/** True when last saved via Mode 2 in-place verify/promote (protects hand-adapted copies from `refreshStale`). */
	editedInPlace: boolean;
	origin: CopyOrigin;
	/** Sorted unique custom element tags used in `<name>.html`. */
	dependencies: string[];
	/** Sorted unique external CSS custom properties referenced (`--*`). */
	tokens: string[];
	themeStylesheet?: string;
	stripped: StrippedItem[];
	setup?: string;
	contexts?: ImplementationContexts;
	/** `sha256:` over `canonicalJson({ html, css })` only. */
	revision: string;
	/** `sha256:` over canonical sorted tag manifest entries (`spec.md` §5.3). */
	fingerprint: string;
	changeNote?: string;
}

export interface PatternSaveRequest {
	/** Required for capture and in-place modes; optional filter in `refreshStale` mode. */
	pattern?: string;
	/** Copy name (`PACK_PATTERNS.copyName`). Required for capture and in-place modes; forbidden with `refreshStale`. */
	name?: string;
	/** Specimen id to capture from (capture mode). */
	id?: string;
	/** Portable target in the rendered specimen (capture mode; mutually exclusive with `point`). */
	target?: PatternTarget;
	/** Pointing `pt-*` id (capture mode; mutually exclusive with `id` and `target`). */
	point?: string;
	checkpoint?: string;
	context?: Partial<SpecimenContext>;
	/** Optional pattern setup key this copy implements; preserved on `replace: true` unless passed. */
	setup?: string;
	/** Required to create a brand-new skeleton `pattern.json`; otherwise an unknown pattern fails `PATTERN_UNKNOWN`. */
	createPattern?: boolean;
	/** Required to overwrite an existing copy or run in-place verify/promote. */
	replace?: boolean;
	/** Required to overwrite an existing `complete` copy with a `draft` result (`COPY_DOWNGRADE_REFUSED` otherwise). */
	allowDowngrade?: boolean;
	/** One line on why this copy revision changed (1..240 code points, never hashed in `revision`). */
	changeNote?: string;
	/** Lifecycle status stored on the copy record; preserved on `replace: true` / `refreshStale` unless passed. */
	lifecycle?: PatternStatus;
	/** Replacement copy name within the same pattern; allowed only when `lifecycle === 'deprecated'`. */
	replacedBy?: string;
	/** Refresh every copy whose `fingerprint` is stale against the current manifests. */
	refreshStale?: boolean;
	/** Only with `refreshStale: true`: list stale copies with no browser and write nothing. */
	dryRun?: boolean;
}

export interface PatternSaveResult {
	pattern: string;
	implementation: string;
	/** Completeness status of the saved copy. */
	status: 'complete' | 'draft';
	/** Lifecycle status carried into pack format 2. */
	lifecycle: PatternStatus;
	replacedBy?: string;
	/** `sha256:` over `canonicalJson({ html, css })` only. */
	revision: string;
	/** `sha256:` over canonical sorted tag manifest entries (`spec.md` §5.3). */
	fingerprint: string;
	/** External CSS custom properties referenced inside the region (`--*`, sorted). */
	tokens: string[];
	themeStylesheet?: string;
	/** Files written, relative to the bench root. */
	written: string[];
	created: { pattern: boolean; copy: boolean };
	stripped: StrippedItem[];
	remount: {
		same: boolean;
		/** Console errors and uncaught page errors observed during the standalone remount. */
		errors: string[];
		differences?: string[];
	};
	/** Remount screenshot under `.specimen/copies/<pattern>/<name>.png`, relative to the bench root. */
	screenshot: string;
	/** Missing pattern guidance sections. Never auto-authored. */
	gaps: ('summary' | 'useWhen' | 'avoidWhen' | 'keep' | 'customize')[];
}

export interface PatternBatchPreviewEntry {
	pattern: string;
	name: string;
	/** The copy source record, relative to the bench root. */
	file: string;
	/** Tags the copy references; the stored fingerprint does not say which of them changed. */
	tags: string[];
	origin: CopyOrigin;
	/** `false` when `editedInPlace === true` or `origin.target` is absent. */
	canAutoRefresh: boolean;
	reason?: string;
}

export interface PatternBatchRefreshResult {
	dryRun: boolean;
	/** Populated when `dryRun: true` (no browser, no files written). */
	preview?: PatternBatchPreviewEntry[];
	/** Populated when `dryRun` is false or omitted. */
	refreshed: PatternSaveResult[];
	downgraded: Array<{
		pattern: string;
		name: string;
		code: 'COPY_DOWNGRADE_REFUSED';
		stripped: StrippedItem[];
		errors: string[];
		/** What else differed when the copy remounted, such as boxes or lost state. */
		differences?: string[];
		suggestion?: string;
	}>;
	failed: Array<{
		pattern: string;
		name: string;
		code: string;
		message: string;
		/** How to recover, as the error that stopped this copy states it. */
		suggestion?: string;
	}>;
}

/** What the page returns for a region extracted at capture (`src/browser/region.ts`). */
export interface RegionExtract {
	/** The region root's tag. */
	tag: string;
	/** Light DOM outer HTML after stripping, before attribute normalization. */
	html: string;
	/** CSS rules from the page's stylesheets that match an element in the region. */
	css: string;
	/** Inline `<script>` elements removed. */
	scripts: number;
	/** Elements whose inline `on*` attributes were removed. */
	handlers: number;
	/** Handlers bound to light DOM elements (`on*` attributes, properties, listeners), by relative ref. */
	bindings: Record<string, string[]>;
	/** Each element's own text, light and open shadow DOM, by relative ref; empty text is left out. */
	texts: Record<string, string>;
	/** With `audit`: page rules (not the copy's own styles) that match an element in the region. */
	rules: string[];
	/** With `audit`: the copy's own rules that still match an element of the region alone. */
	own: string[];
	/** With `audit`: every rule of the copy's own stylesheet, as the browser serializes it. */
	ownSheet: string;
	/** Handlers on the region's ancestors up to the mount root, as `<tag> kinds`: delegated ones. */
	ancestors: string[];
	/** Listeners on the document and the window, one entry each, as `document:click`. */
	globals: string[];
	/** Custom element tags removed because nothing admits them. */
	unmanifested: string[];
	/** Refs, relative to the region root, of removed elements (empty string for the root). */
	removed: string[];
	/** Light DOM element tags in document order, `<template>` content included, before stripping. */
	tags: string[];
	/** The same for the markup saved, after stripping: what the copy's `dependencies` come from. */
	kept: string[];
}

/** Sent with a render: extract the region at `ref` when the page is captured. */
export interface RegionExtractRequest {
	ref: string;
	/** Custom element tags the copy may keep; any other is stripped as `unmanifested-element`. */
	allowedTags: string[];
	/** Report the rules of the page's own stylesheets that match the region, not the copy's. */
	audit?: boolean;
}

/** One render `specimen-pattern-save` asks the bench runtime for. */
export interface CopyRenderRequest {
	id: string;
	checkpoint?: string;
	context?: Partial<SpecimenContext>;
	/** Resolve this target to its positional ref (the host climbs nothing; the caller does). */
	target?: PatternTarget;
	/** Extract this region at capture. */
	extract?: RegionExtractRequest;
	/** Mount this markup after loading the entry's module, in place of the entry. */
	remount?: string;
	/** Mount `remount` alone, as a saved copy (`SpecimenEntry.isolated`). */
	isolated?: boolean;
	/** Screenshot path relative to the bench root. */
	screenshot?: string;
}

/** What one such render showed. */
export interface CopyRenderResult {
	/** The resolved target's ref, when the request named a target. */
	ref: string | null;
	region: RegionExtract | null;
	elements: ElementObservation[];
	/** Console errors and uncaught page errors during the render. */
	errors: string[];
	/** Whether every custom element was defined when the page was captured. */
	ready: 'ready' | 'elements-undefined' | null;
	/** Whether the host read elements' roles; when the page changed under it, it read none. */
	rolesRead: boolean;
	screenshot: string | null;
}
