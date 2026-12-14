import { readFile, stat } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
	readAllDecisions,
	readDecisionRecord,
	supersededIdsFromRecords,
	typedError,
	writeDecisionFile,
} from './decisions-store.js';
import { sourceState } from './provenance.js';
import {
	assertRealContained,
	assertRealFileContained,
	specimenDataDir,
	withFileLock,
} from './sets.js';
import type {
	ChoiceDecisionRecord,
	DecisionDiscardExport,
	DecisionDiscardRequest,
	DecisionDiscardResult,
	DecisionRestoreRequest,
	DecisionRestoreResult,
	DiscardDecisionOptions,
	RestoreDecisionOptions,
	SpecimenEntry,
} from './types.js';
import { parseDecisionDiscardRequest, parseDecisionRestoreRequest } from './validate.js';

const REEXPORT_EXTENSIONS = ['', '.ts', '.tsx', '.js', '.mjs', '.jsx', '/index.ts', '/index.js'];
const MAX_REEXPORT_DEPTH = 4;
const SAFE_GIT_REVISION = /^[0-9a-f]{4,64}$/i;
const SAFE_RELATIVE_MODULE = /^[A-Za-z0-9._/@-]+$/;

function escapeRegex(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function isSafeGitRevision(value: string | undefined): value is string {
	return typeof value === 'string' && SAFE_GIT_REVISION.test(value);
}

function isSafeModulePathForGitShow(value: string | undefined): value is string {
	return (
		typeof value === 'string' &&
		value.length > 0 &&
		!value.startsWith('-') &&
		!value.startsWith('/') &&
		SAFE_RELATIVE_MODULE.test(value) &&
		!value.split('/').includes('..')
	);
}

/**
 * Strip comments and (unless `keepStrings`) string/template literal contents.
 * Single- and double-quoted strings stop at unescaped newlines so apostrophes in JSX text
 * (`<p>Don't</p>`) or single-line regex literals (`/'/`) never swallow later exports.
 * Template literals track nested `${ ... }` interpolations recursively (handling nested Lit templates).
 */
function stripCommentsAndStrings(source: string, keepStrings = false): string {
	let out = '';
	let i = 0;
	const n = source.length;

	const scanTemplate = (): void => {
		out += keepStrings ? '`' : '""';
		i++;
		while (i < n) {
			const c = source[i] as string;
			if (c === '\\') {
				if (keepStrings) out += c + (source[i + 1] ?? '');
				i += 2;
				continue;
			}
			if (c === '`') {
				if (keepStrings) out += c;
				i++;
				return;
			}
			if (c === '$' && source[i + 1] === '{') {
				if (keepStrings) out += '${';
				else out += ' ';
				i += 2;
				scanBlock(true);
				if (keepStrings) out += '}';
				else out += ' ';
				continue;
			}
			if (keepStrings) out += c;
			else if (c === '\n') out += '\n';
			i++;
		}
	};

	const scanBlock = (stopOnClosingBrace: boolean): void => {
		let braceDepth = 0;
		while (i < n) {
			const ch = source[i] as string;
			const next = source[i + 1];
			if (ch === '/' && next === '/') {
				i += 2;
				while (i < n && source[i] !== '\n') i++;
				continue;
			}
			if (ch === '/' && next === '*') {
				i += 2;
				while (i < n && !(source[i] === '*' && source[i + 1] === '/')) {
					if (source[i] === '\n') out += '\n';
					i++;
				}
				i += 2;
				out += ' ';
				continue;
			}
			if (ch === '`') {
				scanTemplate();
				continue;
			}
			if (ch === "'" || ch === '"') {
				const quote = ch;
				out += keepStrings ? quote : `${quote}${quote}`;
				i++;
				while (i < n) {
					const c = source[i] as string;
					if (c === '\\') {
						if (keepStrings) out += c + (source[i + 1] ?? '');
						i += 2;
						continue;
					}
					if (c === '\n') {
						// Unescaped newline cannot appear inside a JS/TS single- or double-quoted string;
						// stop here so JSX text apostrophes or regex quotes never consume later lines.
						out += '\n';
						i++;
						break;
					}
					if (c === quote) {
						if (keepStrings) out += c;
						i++;
						break;
					}
					if (keepStrings) out += c;
					i++;
				}
				continue;
			}
			if (stopOnClosingBrace) {
				if (ch === '{') {
					braceDepth++;
				} else if (ch === '}') {
					if (braceDepth === 0) {
						i++;
						return;
					}
					braceDepth--;
				}
			}
			out += ch;
			i++;
		}
	};

	scanBlock(false);
	return out;
}

/**
 * Statically check whether JS/TS module source defines a runtime export named `exportName`.
 * Ignores comments, string literals, and TypeScript `export type` / `export interface` forms.
 */
export function moduleSourceHasExport(source: string, exportName: string): boolean {
	const cleaned = stripCommentsAndStrings(source);
	const escaped = escapeRegex(exportName);

	if (exportName === 'default') {
		if (/\bexport\s+default\b/.test(cleaned)) return true;
	} else {
		const declPattern = new RegExp(
			`\\bexport\\s+(?:declare\\s+)?(?:(?:const|let|var)\\s+${escaped}\\b|(?:async\\s+)?function\\s*\\*?\\s*${escaped}\\b|(?:abstract\\s+)?class\\s+${escaped}\\b|(?:const\\s+)?enum\\s+${escaped}\\b)`
		);
		if (declPattern.test(cleaned)) return true;

		const namespacePattern = new RegExp(`\\bexport\\s+\\*\\s+as\\s+${escaped}\\b`);
		if (namespacePattern.test(cleaned)) return true;

		const destructureRe = /\bexport\s+(?:const|let|var)\s*\{([^}]*)\}/g;
		for (const match of cleaned.matchAll(destructureRe)) {
			const body = match[1] ?? '';
			for (const rawPart of body.split(',')) {
				const part = rawPart
					.trim()
					.replace(/=[\s\S]*$/, '')
					.trim();
				if (!part) continue;
				const colonIdx = part.lastIndexOf(':');
				const bound = (colonIdx >= 0 ? part.slice(colonIdx + 1) : part).trim();
				if (bound === exportName) return true;
			}
		}
	}

	const exportListRe = /\bexport\s+(type\s+)?\{([^}]*)\}/g;
	for (const match of cleaned.matchAll(exportListRe)) {
		if (match[1]) continue;
		const body = match[2] ?? '';
		for (const rawItem of body.split(',')) {
			const item = rawItem.trim();
			if (!item || /^type\s+/.test(item)) continue;
			const asMatch = /\bas\s+([A-Za-z_$][A-Za-z0-9_$]*)$/.exec(item);
			const exported = asMatch ? asMatch[1] : item;
			if (exported === exportName) return true;
		}
	}

	return false;
}

function extractWildcardReexports(source: string): string[] {
	const withoutComments = stripCommentsAndStrings(source, true);
	const targets: string[] = [];
	const re = /\bexport\s+\*\s+from\s+(['"])([^'"]+)\1/g;
	for (const match of withoutComments.matchAll(re)) {
		const spec = match[2];
		if (spec) targets.push(spec);
	}
	return targets;
}

async function resolveRelativeReexport(
	root: string,
	fromFile: string,
	specifier: string
): Promise<string | null> {
	const base = dirname(fromFile);
	const stripped = specifier.replace(/\.js$/, '');
	const candidates = [specifier, ...(stripped !== specifier ? [stripped] : [])];
	for (const candidate of candidates) {
		for (const ext of REEXPORT_EXTENSIONS) {
			const full = resolve(base, `${candidate}${ext}`);
			try {
				await assertRealFileContained(root, full, `Re-export escapes root: ${specifier}`);
				if ((await stat(full)).isFile()) return full;
			} catch {
				// Try the next extension candidate.
			}
		}
	}
	return null;
}

async function fileHasExport(
	root: string,
	filePath: string,
	exportName: string,
	visited: Set<string> = new Set(),
	depth = 0
): Promise<boolean> {
	try {
		await assertRealFileContained(root, filePath, `Specimen module escapes root: ${filePath}`);
	} catch {
		return false;
	}
	if (visited.has(filePath)) return false;
	visited.add(filePath);

	let source: string;
	try {
		source = await readFile(filePath, 'utf8');
	} catch {
		return false;
	}

	if (moduleSourceHasExport(source, exportName)) return true;

	const wildcardTargets = extractWildcardReexports(source);
	if (wildcardTargets.length === 0 || depth >= MAX_REEXPORT_DEPTH) return false;
	for (const specifier of wildcardTargets) {
		// Only resolve relative re-exports; bare package specifiers do not prove a local variant export exists.
		if (!specifier.startsWith('.')) continue;
		const resolved = await resolveRelativeReexport(root, filePath, specifier);
		if (resolved && (await fileHasExport(root, resolved, exportName, visited, depth + 1))) {
			return true;
		}
	}
	return false;
}

/**
 * Derive the conventional PascalCase specimen export name from a CSF/Specimen id
 * (for example `toolbar--compact` -> `Compact`, `list--empty-plain` -> `EmptyPlain`).
 */
export function inferExportNameFromVariantId(variantId: string): string {
	const sepIndex = variantId.indexOf('--');
	const segment = sepIndex >= 0 ? variantId.slice(sepIndex + 2) : variantId;
	const parts = segment
		.split(/[^a-zA-Z0-9]+/)
		.filter((part) => part.length > 0)
		.map((part) => `${part[0]?.toUpperCase() ?? ''}${part.slice(1)}`);
	return parts.length > 0 ? parts.join('') : variantId;
}

function normalizePosixRelative(value: string): string {
	let normalized = value.replaceAll('\\', '/');
	while (normalized.startsWith('./')) normalized = normalized.slice(2);
	return normalized;
}

function normalizeModuleRelPath(
	root: string,
	entry: SpecimenEntry,
	modules?: Readonly<Record<string, string>>
): string {
	const absModule = modules?.[entry.id];
	if (absModule) {
		const rel = relative(resolve(root), resolve(absModule));
		if (rel && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)) {
			return normalizePosixRelative(rel);
		}
	}
	return normalizePosixRelative(entry.module);
}

async function resolveCurrentChoice(
	root: string,
	decisionId: string,
	actionLabel: 'discard' | 'restore'
): Promise<ChoiceDecisionRecord> {
	const record = await readDecisionRecord(root, decisionId);
	if (record.kind !== 'choice') {
		throw typedError(
			'DECISION_NOT_FOUND',
			`Decision ${decisionId} is a ${record.kind}, not a choice, and has no variants to ${actionLabel}.`,
			'Use decision-list to see current choice decision ids.',
			{ decision: decisionId }
		);
	}
	const allExisting = await readAllDecisions(root);
	if (record.status !== 'current' || supersededIdsFromRecords(allExisting).has(record.id)) {
		throw typedError(
			'DECISION_NOT_FOUND',
			`Decision ${decisionId} is already superseded.`,
			'Use decision-list to see current choice decision ids.',
			{ decision: decisionId }
		);
	}
	return record;
}

async function resolveCurrentRevision(
	root: string,
	options: DiscardDecisionOptions
): Promise<string | null> {
	if (options.revision !== undefined) {
		const trimmed = options.revision?.trim();
		return trimmed ? trimmed : null;
	}
	if (options.getRevision) {
		const value = await options.getRevision();
		const trimmed = value?.trim();
		return trimmed ? trimmed : null;
	}
	const { revision } = await sourceState(root);
	const trimmed = revision?.trim();
	return trimmed ? trimmed : null;
}

/**
 * Move kept variants of a current choice decision to `discarded`, recording the git revision in
 * `discardedAt` and returning the specimen exports that can now be deleted.
 * Refuses discarding the chosen variant (`CHOSEN_VARIANT`) or unknown variants (`VARIANT_NOT_FOUND`).
 */
export async function discardDecision(
	root: string,
	rawRequest: DecisionDiscardRequest,
	options: DiscardDecisionOptions = {}
): Promise<DecisionDiscardResult> {
	const request = parseDecisionDiscardRequest(rawRequest);
	const lockPath = join(specimenDataDir(root), '.decisions.lock');
	await assertRealContained(root, lockPath, `Decision lock escapes root: ${lockPath}`);

	return withFileLock(lockPath, async () => {
		const record = await resolveCurrentChoice(root, request.decision, 'discard');

		for (const variant of request.variants) {
			if (!record.variants.includes(variant)) {
				throw typedError(
					'VARIANT_NOT_FOUND',
					`Variant not found in decision ${record.id}: ${variant}`,
					`Choose from the decision's variants: ${record.variants.join(', ')}.`,
					{ decision: record.id, variant, variants: record.variants }
				);
			}
			if (variant === record.chosen) {
				throw typedError(
					'CHOSEN_VARIANT',
					`Cannot discard the chosen variant ${variant} of decision ${record.id}.`,
					`Use decision-record with supersedes: "${record.id}" to change the choice first.`,
					{ decision: record.id, variant, chosen: record.chosen }
				);
			}
		}

		const revision = await resolveCurrentRevision(root, options);
		const entryById = new Map((options.entries ?? []).map((entry) => [entry.id, entry]));
		const exportsList: DecisionDiscardExport[] = [];
		for (const variant of request.variants) {
			const entry = entryById.get(variant);
			if (!entry) continue;
			exportsList.push({
				module: normalizeModuleRelPath(root, entry, options.modules),
				exportName: entry.exportName,
			});
		}

		const nextDiscardedSet = new Set([...record.discarded, ...request.variants]);
		const discarded = record.variants.filter(
			(variant) => variant !== record.chosen && nextDiscardedSet.has(variant)
		);
		const kept = record.variants.filter(
			(variant) => variant !== record.chosen && !nextDiscardedSet.has(variant)
		);

		const nextDiscardedAt: Record<string, string> = {};
		if (record.discardedAt) {
			for (const [variant, rev] of Object.entries(record.discardedAt)) {
				if (nextDiscardedSet.has(variant)) nextDiscardedAt[variant] = rev;
			}
		}
		if (revision !== null) {
			for (const variant of request.variants) {
				if (!Object.hasOwn(nextDiscardedAt, variant)) {
					nextDiscardedAt[variant] = revision;
				}
			}
		}

		const { discardedAt: _priorDiscardedAt, ...rest } = record;
		const updatedRecord: ChoiceDecisionRecord = {
			...rest,
			kept,
			discarded,
			...(Object.keys(nextDiscardedAt).length > 0 ? { discardedAt: nextDiscardedAt } : {}),
		};
		await writeDecisionFile(root, updatedRecord);

		return {
			discarded,
			kept,
			exports: exportsList,
			revision,
		};
	});
}

/**
 * Move discarded variants of a current choice decision back to `kept` when their specimen export
 * still exists in the codebase; refuses with `EXPORT_MISSING` naming the missing export and the
 * `discardedAt` revision otherwise. Variants already in `kept` are an idempotent no-op.
 */
export async function restoreDecision(
	root: string,
	rawRequest: DecisionRestoreRequest,
	options: RestoreDecisionOptions = {}
): Promise<DecisionRestoreResult> {
	const request = parseDecisionRestoreRequest(rawRequest);
	const lockPath = join(specimenDataDir(root), '.decisions.lock');
	await assertRealContained(root, lockPath, `Decision lock escapes root: ${lockPath}`);

	return withFileLock(lockPath, async () => {
		const record = await resolveCurrentChoice(root, request.decision, 'restore');
		const entryById = new Map((options.entries ?? []).map((entry) => [entry.id, entry]));

		for (const variant of request.variants) {
			if (!record.variants.includes(variant)) {
				throw typedError(
					'VARIANT_NOT_FOUND',
					`Variant not found in decision ${record.id}: ${variant}`,
					`Choose from the decision's variants: ${record.variants.join(', ')}.`,
					{ decision: record.id, variant, variants: record.variants }
				);
			}
			if (variant === record.chosen) {
				throw typedError(
					'CHOSEN_VARIANT',
					`Variant ${variant} is already the chosen variant of decision ${record.id}.`,
					`Pass a discarded variant to restore, or use decision-record with supersedes to change the choice.`,
					{ decision: record.id, variant, chosen: record.chosen }
				);
			}
			// Already kept (not discarded): idempotent no-op.
			if (!record.discarded.includes(variant)) {
				continue;
			}

			const entry = entryById.get(variant);
			let exportExists: boolean;
			if (options.checkExport) {
				exportExists = await options.checkExport(variant, entry);
			} else if (!entry) {
				exportExists = false;
			} else {
				const absModule = options.modules?.[entry.id] ?? resolve(root, entry.module);
				exportExists = await fileHasExport(root, absModule, entry.exportName);
			}

			if (!exportExists) {
				const exportName = entry?.exportName ?? inferExportNameFromVariantId(variant);
				const moduleRel = entry ? normalizeModuleRelPath(root, entry, options.modules) : undefined;
				const rawRevision = record.discardedAt?.[variant];
				const safeRevision = isSafeGitRevision(rawRevision) ? rawRevision : undefined;
				const safeGitHint =
					safeRevision && isSafeModulePathForGitShow(moduleRel)
						? ` (for example, git show ${safeRevision}:${moduleRel})`
						: '';
				const suggestion = safeRevision
					? `Recover export ${exportName} from revision ${safeRevision}${safeGitHint}, then run decision-restore again.`
					: `Restore export ${exportName} for variant ${variant} in the codebase, then run decision-restore again.`;
				throw typedError(
					'EXPORT_MISSING',
					`Export ${exportName} for variant ${variant} of decision ${record.id} is missing${moduleRel ? ` in ${moduleRel}` : ''}.`,
					suggestion,
					{
						decision: record.id,
						variant,
						exportName,
						...(moduleRel ? { module: moduleRel } : {}),
						...(safeRevision ? { revision: safeRevision } : {}),
					}
				);
			}
		}

		const restoreSet = new Set(request.variants);
		const nextDiscardedSet = new Set(
			record.discarded.filter((variant) => !restoreSet.has(variant))
		);
		const discarded = record.variants.filter(
			(variant) => variant !== record.chosen && nextDiscardedSet.has(variant)
		);
		const kept = record.variants.filter(
			(variant) => variant !== record.chosen && !nextDiscardedSet.has(variant)
		);

		const nextDiscardedAt: Record<string, string> = {};
		if (record.discardedAt) {
			for (const [variant, rev] of Object.entries(record.discardedAt)) {
				if (nextDiscardedSet.has(variant)) nextDiscardedAt[variant] = rev;
			}
		}

		const { discardedAt: _priorDiscardedAt, ...rest } = record;
		const updatedRecord: ChoiceDecisionRecord = {
			...rest,
			kept,
			discarded,
			...(Object.keys(nextDiscardedAt).length > 0 ? { discardedAt: nextDiscardedAt } : {}),
		};
		await writeDecisionFile(root, updatedRecord);

		return { kept, discarded };
	});
}
