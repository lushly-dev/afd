#!/usr/bin/env node
/**
 * Resolves a merge whose conflicts in generated Markdown tables lie strictly inside
 * `<!-- generated:(capabilities|spec-registry):...:start/end -->` markers (#3084).
 *
 * The factory lane runs this, as a `[[plugins.factory.regenerate]]` command in `botcore.toml`,
 * while the merge of `main` is still open:
 *
 *   node scripts/generated-tables-merge.mjs [--only-own]
 *
 * For each unmerged generated-table file (`docs/language-parity.md`, `spec/registry.md`, or any
 * `spec/*.md` target listed in `spec/capabilities/catalog.json`):
 * 1. Verifies no generator input (`spec/capabilities/*.json`, `spec/registry.json`,
 *    `spec/vectors/error-codes.json`, `spec/VERSION`) is unmerged, and validates canonical path
 *    containment (rejecting symlinks and traversal outside the checkout).
 * 2. Reads all three git index stages (`:1:` base, `:2:` HEAD/branch, `:3:` MERGE_HEAD/main),
 *    replaces each generated marker region with a placeholder, and runs a 3-way `git merge-file`
 *    on the surrounding prose and markers. Any conflict outside generated regions refuses (exit 1).
 * 3. Regenerates the tables on the merged tree via `checkCapabilities({ write: true })` and
 *    `checkSpecRegistry({ write: true })`, refusing on any generator error or unexpected write to a
 *    file outside the conflicting set.
 * 4. Verifies row order and cell-by-cell diffs against `main` (`:3:`) so the regenerated diff
 *    contains only the branch's own generated rows/cells (exact cell match for capability and
 *    profile tables; exact derived `ownerStatus` rollup for `spec-registry:languages`). Any
 *    same-cell conflict, unexpected reordering, lost branch edit, or unrelated drift refuses
 *    (exit 1) and restores only files this resolver modified before exiting.
 * 5. Stages the resolved files with `git add`.
 */
import { execFileSync } from 'node:child_process';
import {
	existsSync,
	lstatSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve as resolvePath, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkCapabilities } from './check-capabilities.mjs';
import { checkSpecRegistry, ownerStatus, owners, RENDERED } from './check-spec-registry.mjs';

const MARKER_RE = /<!--\s*generated:(capabilities|spec-registry):([^:\s]+):(start|end)\s*-->/g;
const AGGREGATE_REGIONS = new Set(['spec-registry:languages']);
const GENERATOR_INPUT_RE =
	/^(?:spec\/capabilities\/[^/]+\.json|spec\/registry\.json|spec\/vectors\/error-codes\.json|spec\/VERSION)$/;

export class GeneratedTableConflict extends Error {}

function normalizeEol(text) {
	return text.replace(/\r\n/g, '\n');
}

function applyEol(text, eol) {
	return eol === '\r\n' ? text.replace(/\n/g, '\r\n') : text;
}

/** Validate `relPath` is a safe, non-symlink file path contained within `root`. */
export function assertSafeCheckoutPath(root, relPath) {
	if (
		typeof relPath !== 'string' ||
		!relPath ||
		relPath.startsWith('/') ||
		relPath.includes('\\') ||
		relPath.includes('\0') ||
		/^[A-Za-z]:/.test(relPath) ||
		isAbsolute(relPath) ||
		relPath.split('/').some((seg) => seg === '' || seg === '.' || seg === '..')
	) {
		throw new GeneratedTableConflict(`unsafe generated-table path: ${String(relPath)}`);
	}
	const realRoot = realpathSync(root);
	const abs = resolvePath(realRoot, relPath);
	const rel = relative(realRoot, abs);
	if (!rel || isAbsolute(rel) || rel.startsWith('..') || rel.startsWith(sep)) {
		throw new GeneratedTableConflict(`generated-table path escapes checkout: ${relPath}`);
	}
	// Reject symlinks (including dangling symlinks) on the target or any existing ancestor inside the checkout.
	let probe = abs;
	while (probe !== realRoot) {
		let stat = null;
		try {
			stat = lstatSync(probe);
		} catch (error) {
			if (error?.code !== 'ENOENT') throw error;
		}
		if (stat) {
			if (stat.isSymbolicLink()) {
				throw new GeneratedTableConflict(`generated-table path traverses a symlink: ${relPath}`);
			}
			const realProbe = realpathSync(probe);
			const relProbe = relative(realRoot, realProbe);
			if (isAbsolute(relProbe) || relProbe.startsWith('..')) {
				throw new GeneratedTableConflict(`generated-table path escapes checkout: ${relPath}`);
			}
		}
		const parent = dirname(probe);
		if (parent === probe) break;
		probe = parent;
	}
	return abs;
}

/** Return the validated set of files owned by the capability and spec-registry table generators. */
export function ownedGeneratedFiles(root) {
	const owned = new Set();
	for (const item of RENDERED) {
		assertSafeCheckoutPath(root, item.file);
		owned.add(item.file);
	}
	const catalogPath = join(root, 'spec/capabilities/catalog.json');
	if (existsSync(catalogPath)) {
		let catalog;
		try {
			catalog = JSON.parse(readFileSync(catalogPath, 'utf8'));
		} catch (error) {
			throw new GeneratedTableConflict(
				`spec/capabilities/catalog.json is not valid JSON: ${error instanceof Error ? error.message : String(error)}`
			);
		}
		for (const table of catalog?.tables ?? []) {
			if (typeof table?.file === 'string' && table.file) {
				assertSafeCheckoutPath(root, table.file);
				owned.add(table.file);
			}
		}
	}
	return owned;
}

/**
 * Parse every `<!-- generated:(capabilities|spec-registry):<id>:start/end -->` block in `text`.
 */
export function extractRegions(text, fileLabel) {
	const normalized = normalizeEol(text);
	const matches = [...normalized.matchAll(MARKER_RE)];
	const regions = new Map();
	let open = null;
	let cursor = 0;
	let placeholderText = '';

	for (const match of matches) {
		const [full, kind, id, edge] = match;
		const key = `${kind}:${id}`;
		const startPos = match.index;
		const endPos = startPos + full.length;
		if (edge === 'start') {
			if (open) {
				throw new GeneratedTableConflict(
					`${fileLabel}: nested generated marker "${key}" inside "${open.key}"`
				);
			}
			if (regions.has(key)) {
				throw new GeneratedTableConflict(`${fileLabel}: duplicate generated marker "${key}"`);
			}
			open = { key, kind, id, tagEnd: endPos };
			placeholderText += normalized.slice(cursor, endPos);
		} else {
			if (!open || open.key !== key) {
				throw new GeneratedTableConflict(
					`${fileLabel}: unmatched end marker "${key}"${open ? ` while "${open.key}" is open` : ''}`
				);
			}
			const rawBody = normalized.slice(open.tagEnd, startPos);
			regions.set(key, { kind, id, body: rawBody });
			placeholderText += `\n__AFD_GENERATED_REGION_${kind}_${id}__\n${full}`;
			cursor = endPos;
			open = null;
		}
	}
	if (open) {
		throw new GeneratedTableConflict(`${fileLabel}: unclosed generated marker "${open.key}"`);
	}
	placeholderText += normalized.slice(cursor);
	return { placeholderText, regions };
}

/** Split one Markdown table row on unescaped `|` boundaries. */
export function splitTableRow(line) {
	const trimmed = line.trim();
	if (!trimmed.startsWith('|') || !trimmed.endsWith('|')) return null;
	const inner = trimmed.slice(1, -1);
	const cells = [];
	let current = '';
	for (let i = 0; i < inner.length; i++) {
		const ch = inner[i];
		if (ch === '\\' && i + 1 < inner.length && inner[i + 1] === '|') {
			current += '\\|';
			i++;
		} else if (ch === '|') {
			cells.push(current.trim());
			current = '';
		} else {
			current += ch;
		}
	}
	cells.push(current.trim());
	return cells;
}

/** Parse a generated Markdown table block into header, separator, ordered keys, and keyed rows. */
export function parseTableBlock(body, label) {
	const lines = normalizeEol(body)
		.split('\n')
		.filter((line) => line.length > 0);
	if (lines.length < 2) {
		throw new GeneratedTableConflict(`${label}: generated region does not hold a Markdown table`);
	}
	const header = splitTableRow(lines[0]);
	const separator = splitTableRow(lines[1]);
	if (!header || !separator || header.length !== separator.length) {
		throw new GeneratedTableConflict(`${label}: malformed Markdown table header`);
	}
	const rows = new Map();
	const order = [];
	for (const raw of lines.slice(2)) {
		const cells = splitTableRow(raw);
		if (!cells || cells.length !== header.length) {
			throw new GeneratedTableConflict(`${label}: malformed Markdown table row: ${raw}`);
		}
		const key = cells[0];
		if (rows.has(key)) {
			throw new GeneratedTableConflict(`${label}: duplicate row key "${key}"`);
		}
		rows.set(key, { key, cells, raw });
		order.push(key);
	}
	return { headerLine: lines[0], separatorLine: lines[1], columnCount: header.length, rows, order };
}

function sameOrder(a, b) {
	return a.length === b.length && a.every((v, i) => v === b[i]);
}

function verifyRowOrder(label, b, o, t, m) {
	const sharedMT = m.order.filter((k) => t.rows.has(k));
	const sharedTM = t.order.filter((k) => m.rows.has(k));
	if (!sameOrder(sharedMT, sharedTM)) {
		// Reordering relative to main is allowed only if the branch itself reordered those keys
		// against base, main did not also reorder them, and merged matches the branch's order.
		const sharedAll = sharedMT.filter((k) => b.rows.has(k) && o.rows.has(k));
		const bOrd = b.order.filter((k) => sharedAll.includes(k));
		const oOrd = o.order.filter((k) => sharedAll.includes(k));
		const tOrd = t.order.filter((k) => sharedAll.includes(k));
		const mOrd = m.order.filter((k) => sharedAll.includes(k));
		const branchReordered = !sameOrder(oOrd, bOrd);
		const mainReordered = !sameOrder(tOrd, bOrd);
		if (!branchReordered || mainReordered || !sameOrder(mOrd, oOrd)) {
			throw new GeneratedTableConflict(
				`${label}: regenerated table rows were reordered unexpectedly`
			);
		}
	} else {
		// Even when merged matches main's order, reject if the branch intentionally reordered rows
		// relative to base and that reordering was silently lost (when main kept base's order).
		const sharedBO = b.order.filter((k) => o.rows.has(k) && t.rows.has(k) && m.rows.has(k));
		const oOrd = o.order.filter((k) => sharedBO.includes(k));
		const tOrd = t.order.filter((k) => sharedBO.includes(k));
		if (!sameOrder(oOrd, sharedBO) && sameOrder(tOrd, sharedBO)) {
			throw new GeneratedTableConflict(`${label}: branch row ordering was lost after regeneration`);
		}
	}
}

/** Parse a `spec-registry:languages` summary cell into a comparable progress tuple. */
function parseAggregateStatus(cell) {
	if (cell === 'No') return { kind: 'count', yes: 0, total: null };
	if (cell === 'Yes') return { kind: 'yes', yes: null, total: null };
	if (cell === 'N/A' || cell === 'Not tracked') return { kind: cell, yes: null, total: null };
	if (cell === 'Partial') return { kind: 'partial', yes: null, total: 1 };
	const match = /^Partial \((\d+) of (\d+)\)$/.exec(cell);
	if (match) return { kind: 'count', yes: Number(match[1]), total: Number(match[2]) };
	return null;
}

/**
 * Derive exact expected `spec-registry:languages` cells from the 3-way merge of capability
 * manifests and `spec/registry.json` at `base`, `HEAD` (branch), and `MERGE_HEAD` (main).
 */
export function computeExpectedAggregate(git, root) {
	const readJson = (ref, rel) => {
		const raw = git(['show', `${ref}:${rel}`]);
		return JSON.parse(raw);
	};
	let baseRef;
	try {
		baseRef = git(['merge-base', 'HEAD', 'MERGE_HEAD']).trim();
	} catch {
		return null;
	}
	const mergedRegistry = JSON.parse(readFileSync(join(root, 'spec/registry.json'), 'utf8'));
	const mergedCatalog = JSON.parse(
		readFileSync(join(root, 'spec/capabilities/catalog.json'), 'utf8')
	);
	const version = readFileSync(join(root, 'spec/VERSION'), 'utf8').trim();
	const expected = new Map();
	const mergedManifests = new Map();
	for (const lang of mergedCatalog.languages) {
		const rel = `spec/capabilities/${lang.id}.json`;
		const bMan = readJson(baseRef, rel);
		const oMan = readJson('HEAD', rel);
		const tMan = readJson('MERGE_HEAD', rel);
		const curMan = JSON.parse(readFileSync(join(root, rel), 'utf8'));
		const combinedCaps = {};
		const allIds = new Set([
			...Object.keys(bMan.capabilities ?? {}),
			...Object.keys(oMan.capabilities ?? {}),
			...Object.keys(tMan.capabilities ?? {}),
			...Object.keys(curMan.capabilities ?? {}),
		]);
		for (const id of allIds) {
			const bs = bMan.capabilities?.[id]?.status;
			const os = oMan.capabilities?.[id]?.status;
			const ts = tMan.capabilities?.[id]?.status;
			if (os === bs) {
				if (ts !== undefined) combinedCaps[id] = { status: ts };
			} else if (ts === bs || os === ts) {
				if (os !== undefined) combinedCaps[id] = { status: os };
			} else {
				throw new GeneratedTableConflict(
					`${rel}: capability "${id}" status changed on both main (${ts}) and the branch (${os})`
				);
			}
		}
		mergedManifests.set(lang.id, { capabilities: combinedCaps });
	}
	for (const owner of owners(mergedRegistry)) {
		const rowKey = owner.id === 'core' ? `Core ${version}` : `\`${owner.id}\` ${owner.version}`;
		mergedCatalog.languages.forEach((lang, index) => {
			expected.set(`${rowKey}\0${index + 1}`, ownerStatus(owner, mergedManifests.get(lang.id)));
		});
	}
	return expected;
}

/**
 * Assert that in one generated region, the regenerated diff against `main` (`theirs`) contains
 * strictly the branch's (`ours`) generated rows/cells and preserves row order.
 */
export function verifyRegionDiff(
	file,
	regionKey,
	baseBody,
	oursBody,
	theirsBody,
	mergedBody,
	{ expectedAggregate } = {}
) {
	const label = `${file} [${regionKey}]`;
	const b = parseTableBlock(baseBody, `${label} (base)`);
	const o = parseTableBlock(oursBody, `${label} (branch)`);
	const t = parseTableBlock(theirsBody, `${label} (main)`);
	const m = parseTableBlock(mergedBody, `${label} (regenerated)`);

	for (const field of ['headerLine', 'separatorLine']) {
		if (m[field] !== t[field]) {
			const branchChanged = o[field] !== b[field];
			const mainChanged = t[field] !== b[field];
			if (!branchChanged || mainChanged || m[field] !== o[field]) {
				throw new GeneratedTableConflict(`${label}: table header changed unexpectedly`);
			}
		} else if (o[field] !== b[field] && t[field] !== o[field]) {
			throw new GeneratedTableConflict(`${label}: branch table header change was lost`);
		}
	}

	verifyRowOrder(label, b, o, t, m);

	const isAggregate = AGGREGATE_REGIONS.has(regionKey);
	const allKeys = new Set([...b.rows.keys(), ...o.rows.keys(), ...t.rows.keys(), ...m.rows.keys()]);

	for (const key of allKeys) {
		const br = b.rows.get(key);
		const or = o.rows.get(key);
		const tr = t.rows.get(key);
		const mr = m.rows.get(key);

		// Absent in both merged and main.
		if (!mr && !tr) {
			if (or && !br) {
				throw new GeneratedTableConflict(
					`${label}: branch-added row "${key}" disappeared after regeneration`
				);
			}
			continue;
		}

		// Row added in merged vs main: must be a row added by the branch with identical content.
		if (mr && !tr) {
			if (br || !or || mr.raw !== or.raw) {
				throw new GeneratedTableConflict(
					`${label}: regenerated row "${key}" added vs main does not match the branch`
				);
			}
			continue;
		}

		// Row removed in merged vs main: must be a row deleted by the branch and untouched by main.
		if (!mr && tr) {
			if (!br || or || tr.raw !== br.raw) {
				throw new GeneratedTableConflict(
					`${label}: regenerated row "${key}" removed vs main conflicts with main`
				);
			}
			continue;
		}

		// Row exists in both merged and main (whether identical or modified): verify cell-by-cell
		// so a shared edit on column A plus main's edit on column B is accepted, while any lost
		// branch cell edit is caught.
		if (!br && !or) {
			// Row added only by main: must stay identical to main.
			if (mr.raw !== tr.raw) {
				throw new GeneratedTableConflict(
					`${label}: main-added row "${key}" changed unexpectedly after regeneration`
				);
			}
			continue;
		}
		if (!br || !or || br.cells.length !== mr.cells.length || or.cells.length !== mr.cells.length) {
			if (mr.raw === tr.raw && or && !br && or.raw === tr.raw) continue;
			throw new GeneratedTableConflict(
				`${label}: row "${key}" cannot be compared cleanly against base and branch`
			);
		}
		for (let c = 0; c < mr.cells.length; c++) {
			const bc = br.cells[c];
			const oc = or.cells[c];
			const tc = tr.cells[c];
			const mc = mr.cells[c];
			if (isAggregate && expectedAggregate && c > 0) {
				if (oc === bc) {
					if (mc !== tc) {
						throw new GeneratedTableConflict(
							`${label}: row "${key}" column ${c} differs from main although the branch did not change it`
						);
					}
					continue;
				}
				const want = expectedAggregate.get(`${key}\0${c}`);
				if (want === undefined || mc !== want) {
					throw new GeneratedTableConflict(
						`${label}: row "${key}" column ${c} regenerated to "${mc}", expected derived summary "${want}"`
					);
				}
				continue;
			}
			if (mc === tc) {
				if (oc !== bc && tc !== oc) {
					throw new GeneratedTableConflict(
						`${label}: row "${key}" column ${c} branch edit was lost`
					);
				}
				continue;
			}
			// Cell differs from main: the branch MUST have changed this cell.
			if (oc === bc) {
				throw new GeneratedTableConflict(
					`${label}: row "${key}" column ${c} differs from main although the branch did not change it`
				);
			}
			if (isAggregate) {
				if (expectedAggregate) {
					const want = expectedAggregate.get(`${key}\0${c}`);
					if (want === undefined || mc !== want) {
						throw new GeneratedTableConflict(
							`${label}: row "${key}" column ${c} regenerated to "${mc}", expected derived summary "${want}"`
						);
					}
				} else if (tc === bc) {
					if (mc !== oc) {
						throw new GeneratedTableConflict(
							`${label}: row "${key}" column ${c} regenerated to "${mc}", expected branch value "${oc}"`
						);
					}
				} else {
					// Standalone fallback without manifests: verify the combined aggregate did not regress
					// below either side when both advanced from base.
					const bp = parseAggregateStatus(bc);
					const op = parseAggregateStatus(oc);
					const tp = parseAggregateStatus(tc);
					const mp = parseAggregateStatus(mc);
					if (!bp || !op || !tp || !mp) {
						throw new GeneratedTableConflict(
							`${label}: row "${key}" column ${c} has unrecognized aggregate status "${mc}"`
						);
					}
					const total = op.total ?? tp.total ?? bp.total ?? mp.total;
					const toCount = (p) => (p.kind === 'yes' ? total : p.kind === 'count' ? p.yes : null);
					const [bN, oN, tN, mN] = [bp, op, tp, mp].map(toCount);
					if (total === null || bN === null || oN === null || tN === null || mN === null) {
						throw new GeneratedTableConflict(
							`${label}: row "${key}" column ${c} cannot verify combined aggregate "${mc}" without manifests`
						);
					}
					const expectedCount = bN + (oN - bN) + (tN - bN);
					if (mN !== expectedCount) {
						throw new GeneratedTableConflict(
							`${label}: row "${key}" column ${c} regenerated to "${mc}", expected combined count ${expectedCount} of ${total}`
						);
					}
				}
			} else {
				if (tc !== bc) {
					throw new GeneratedTableConflict(
						`${label}: row "${key}" column ${c} changed on both main and the branch`
					);
				}
				if (mc !== oc) {
					throw new GeneratedTableConflict(
						`${label}: row "${key}" column ${c} regenerated to "${mc}", expected branch value "${oc}"`
					);
				}
			}
		}
	}
}

function gitMergeFile(git, ours, base, theirs) {
	const dir = mkdtempSync(join(tmpdir(), 'afd-generated-tables-merge-'));
	try {
		const [ourPath, basePath, theirPath] = ['ours', 'base', 'theirs'].map((name) =>
			join(dir, name)
		);
		writeFileSync(ourPath, ours, 'utf8');
		writeFileSync(basePath, base, 'utf8');
		writeFileSync(theirPath, theirs, 'utf8');
		try {
			return git(['merge-file', '-p', ourPath, basePath, theirPath]);
		} catch {
			return null;
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

/**
 * Resolve generated-table conflicts in the open merge at `root`.
 * Returns the list of resolved and staged relative paths, or throws `GeneratedTableConflict`.
 */
export function resolve(git, root, { onlyOwn = false } = {}) {
	const unmerged = git(['diff', '--name-only', '--diff-filter=U']).split('\n').filter(Boolean);
	if (unmerged.length === 0) throw new GeneratedTableConflict('no merge conflict to resolve');

	for (const path of unmerged) {
		if (GENERATOR_INPUT_RE.test(path)) {
			throw new GeneratedTableConflict(
				`cannot regenerate while generator input ${path} is unmerged`
			);
		}
	}

	const owned = ownedGeneratedFiles(root);
	const targets = [];
	for (const path of unmerged) {
		if (owned.has(path)) {
			targets.push(path);
		} else if (!onlyOwn) {
			throw new GeneratedTableConflict(`${path} is not a registered generated-table file`);
		}
	}
	if (targets.length === 0) {
		throw new GeneratedTableConflict('no generated-table conflict to resolve');
	}

	const showStage = (stage, path) => {
		try {
			return git(['show', `:${stage}:${path}`]);
		} catch {
			return undefined;
		}
	};

	// Phase 1: 3-way merge prose outside generated regions for every target before touching disk.
	const staged = new Map();
	for (const path of targets) {
		const baseRaw = showStage(1, path);
		const oursRaw = showStage(2, path);
		const theirsRaw = showStage(3, path);
		if (baseRaw === undefined || oursRaw === undefined || theirsRaw === undefined) {
			throw new GeneratedTableConflict(
				`${path}: add/add or modify/delete conflict cannot be resolved by regeneration`
			);
		}
		const eol = theirsRaw.includes('\r\n') ? '\r\n' : '\n';
		const baseParsed = extractRegions(baseRaw, `${path} (base)`);
		const oursParsed = extractRegions(oursRaw, `${path} (branch)`);
		const theirsParsed = extractRegions(theirsRaw, `${path} (main)`);
		if (
			baseParsed.regions.size === 0 ||
			oursParsed.regions.size === 0 ||
			theirsParsed.regions.size === 0
		) {
			throw new GeneratedTableConflict(`${path}: contains no generated-table markers`);
		}
		const mergedProse = gitMergeFile(
			git,
			oursParsed.placeholderText,
			baseParsed.placeholderText,
			theirsParsed.placeholderText
		);
		if (mergedProse === null) {
			throw new GeneratedTableConflict(`${path}: conflict outside generated table regions`);
		}
		const mergedProseParsed = extractRegions(mergedProse, `${path} (merged prose)`);
		const allSameCount =
			mergedProseParsed.regions.size === baseParsed.regions.size &&
			baseParsed.regions.size === oursParsed.regions.size &&
			baseParsed.regions.size === theirsParsed.regions.size;
		if (!allSameCount) {
			throw new GeneratedTableConflict(`${path}: generated marker set changed across the merge`);
		}
		for (const key of mergedProseParsed.regions.keys()) {
			if (
				!baseParsed.regions.has(key) ||
				!oursParsed.regions.has(key) ||
				!theirsParsed.regions.has(key)
			) {
				throw new GeneratedTableConflict(
					`${path}: generated marker "${key}" was added or removed across the merge`
				);
			}
		}
		staged.set(path, {
			eol,
			baseRegions: baseParsed.regions,
			oursRegions: oursParsed.regions,
			theirsRegions: theirsParsed.regions,
			mergedProse,
		});
	}

	// Snapshot only validated paths inside the checkout, and restore only files actually modified.
	const preSnapshots = new Map();
	for (const path of owned) {
		const abs = assertSafeCheckoutPath(root, path);
		if (existsSync(abs)) preSnapshots.set(path, { abs, bytes: readFileSync(abs) });
	}
	const modifiedByResolver = new Set();

	try {
		for (const [path, info] of staged) {
			const abs = assertSafeCheckoutPath(root, path);
			writeFileSync(abs, applyEol(info.mergedProse, info.eol), 'utf8');
			modifiedByResolver.add(path);
		}

		const capResult = checkCapabilities({ root, write: true });
		for (const touched of capResult.updated) modifiedByResolver.add(touched);
		if (capResult.problems.length > 0) {
			throw new GeneratedTableConflict(`check-capabilities failed: ${capResult.problems[0]}`);
		}
		const regResult = checkSpecRegistry(root, { write: true });
		for (const touched of regResult.written) modifiedByResolver.add(touched);
		if (regResult.problems.length > 0) {
			throw new GeneratedTableConflict(`check-spec-registry failed: ${regResult.problems[0]}`);
		}

		const targetSet = new Set(targets);
		for (const touched of [...capResult.updated, ...regResult.written]) {
			if (!targetSet.has(touched)) {
				throw new GeneratedTableConflict(
					`regeneration unexpectedly modified non-conflicting file ${touched}`
				);
			}
		}

		const needsAggregate = [...staged.values()].some((info) =>
			[...info.baseRegions.keys()].some((key) => AGGREGATE_REGIONS.has(key))
		);
		const expectedAggregate = needsAggregate ? computeExpectedAggregate(git, root) : null;

		for (const [path, info] of staged) {
			const finalText = readFileSync(assertSafeCheckoutPath(root, path), 'utf8');
			const finalParsed = extractRegions(finalText, `${path} (regenerated)`);
			for (const [key, region] of finalParsed.regions) {
				if (region.body.includes('__AFD_GENERATED_REGION_')) {
					throw new GeneratedTableConflict(
						`${path}: generated region "${key}" was not regenerated by any registered generator`
					);
				}
				verifyRegionDiff(
					path,
					key,
					info.baseRegions.get(key).body,
					info.oursRegions.get(key).body,
					info.theirsRegions.get(key).body,
					region.body,
					{ expectedAggregate }
				);
			}
		}

		git(['add', '--', ...targets]);
		return targets;
	} catch (error) {
		for (const path of modifiedByResolver) {
			const snap = preSnapshots.get(path);
			if (snap) writeFileSync(snap.abs, snap.bytes);
		}
		throw error;
	}
}

function isEntry() {
	try {
		return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
	} catch {
		return false;
	}
}

if (process.argv[1] && isEntry()) {
	const git = (args, cwd) =>
		execFileSync('git', ['-c', 'core.quotePath=false', ...args], {
			cwd,
			encoding: 'utf8',
			stdio: ['ignore', 'pipe', 'pipe'],
			maxBuffer: 64 * 1024 * 1024,
		});
	try {
		const root = git(['rev-parse', '--show-toplevel']).trim();
		const onlyOwn = process.argv.includes('--only-own');
		const resolved = resolve((args) => git(args, root), root, { onlyOwn });
		console.log(`generated-tables-merge: regenerated and staged ${resolved.join(', ')}`);
	} catch (error) {
		const why =
			error instanceof GeneratedTableConflict ? error.message : String(error.stderr || error);
		console.error(`generated-tables-merge: ${why.trim().split('\n')[0]}`);
		process.exitCode = 1;
	}
}
