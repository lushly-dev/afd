/**
 * Workflow-change guard for `scripts/gate-decisions.mjs check` (phase 4 of the test-effectiveness
 * plan, lushly-dev/afd#3490).
 *
 * Uses the repository's strict `yaml` package when available (falling back to a hardened
 * zero-dependency parser in standalone scratch repositories without `node_modules`) and checks:
 *   1. Comparing against the merge base: removing a workflow, removing an event from `on:` (or a
 *      cron from `on.schedule`), narrowing `paths` / `paths-ignore` / `branches` /
 *      `branches-ignore` / `types`, or adding/tightening a job or step `if:` condition on
 *      `github.event_name` / `github.event.schedule` (including via job/step rename) must be
 *      covered by a newly added standing narrowing decision entry (`trigger-narrowed`,
 *      `moved-to-daily`, or `retired`) at the affected scope. Dropping an archived feature's
 *      `docs/features/active/<name>/scenarios/**` glob is no narrowing once git proves the move
 *      (`proveArchivedScenarioMove` in gate-decisions-base.mjs, lushly-dev/afd#4961).
 *   2. Every `moved-to-daily` entry's `schedule` cron must exist in its workflow's `on.schedule`,
 *      and every job/step `if:` referencing `schedule` or a specific cron must match `on.schedule`.
 *   3. Every standing non-retired workflow/check decision (`trigger-narrowed`, `moved-to-daily`,
 *      `kept`, `restored`) must still resolve to a real workflow, job, step (including called
 *      reusable workflows), and hook command (for 4-part check ids) in `.github/workflows/`.
 */

import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';

export const WORKFLOWS_DIR = '.github/workflows';
export const WORKFLOW_FILE = /^[a-z0-9][a-z0-9._-]*\.ya?ml$/i;

const EV_NAME_ACCESS = String.raw`github(?:\s*\.\s*event_name\b|\s*\[\s*['"]event_name['"]\s*\])`;
const EVENT_OBJ_ACCESS = String.raw`github(?:\s*\.\s*event\b|\s*\[\s*['"]event['"]\s*\])`;
const SCHED_ACCESS = String.raw`${EVENT_OBJ_ACCESS}(?:\s*\.\s*schedule\b|\s*\[\s*['"]schedule['"]\s*\])`;

const EVENT_REF = new RegExp(String.raw`\b(?:${EV_NAME_ACCESS}|${SCHED_ACCESS})`, 'i');
const SCHEDULE_EVENT_EQ = new RegExp(
	String.raw`(?:${EV_NAME_ACCESS}\s*==\s*['"]schedule['"]|['"]schedule['"]\s*==\s*${EV_NAME_ACCESS})`,
	'i'
);
const SCHEDULE_CRON_EQ = new RegExp(
	String.raw`(?:${SCHED_ACCESS}\s*==\s*['"]([^'"]+)['"]|['"]([^'"]+)['"]\s*==\s*${SCHED_ACCESS})`,
	'gi'
);
const MATRIX_EXPR = /\$\{\{[^}]*\}\}/g;
const LEFTHOOK_FILES = ['lefthook.yml', 'lefthook.yaml', '.lefthook.yml', '.lefthook.yaml'];
const LEFTHOOK_RUN =
	/(?:^|[\s;&|(])(?:npx\s+|pnpm\s+(?:exec\s+)?)?lefthook\s+run\s+([A-Za-z0-9][\w-]*)/;
const SCRIPT_CALL = /^(?:pnpm|npm|yarn)(?:\s+run)?\s+([A-Za-z0-9][A-Za-z0-9:_.-]*)(?=\s|$)/;

const DEFAULT_TYPES = {
	pull_request: ['opened', 'synchronize', 'reopened'],
	merge_group: ['checks_requested'],
};

let yamlLib = null;
try {
	const req = createRequire(new URL('../packages/testing/package.json', import.meta.url));
	yamlLib = req('yaml');
} catch {
	yamlLib = null;
}

const emptyFilter = () => ({
	paths: null,
	pathsIgnore: null,
	branches: null,
	branchesIgnore: null,
	types: null,
});

// ---------------------------------------------------------------------------------------------
// Strict YAML parser (via `yaml` package) + hardened zero-dependency fallback

function toStringList(value) {
	if (value === undefined || value === null) return null;
	if (Array.isArray(value)) return value.map((item) => String(item));
	if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean')
		return [String(value)];
	return null;
}

function firstNonEmptyLine(text) {
	if (typeof text !== 'string') return null;
	for (const line of text.replaceAll('\r\n', '\n').split('\n')) {
		const trimmed = line.trim();
		if (trimmed) return trimmed;
	}
	return '';
}

function normalizeScalar(value) {
	if (value === undefined || value === null) return null;
	return String(value).replaceAll('\r\n', '\n').replace(/\s+/g, ' ').trim();
}

function normalizeParsedObject(doc) {
	const events = new Set();
	const schedules = [];
	const filters = {};
	const rawOn = doc.on ?? doc.true;
	if (typeof rawOn === 'string') {
		events.add(rawOn);
	} else if (Array.isArray(rawOn)) {
		for (const item of rawOn) events.add(String(item));
	} else if (rawOn && typeof rawOn === 'object') {
		for (const [ev, cfg] of Object.entries(rawOn)) {
			events.add(ev);
			if (ev === 'schedule' && Array.isArray(cfg)) {
				for (const item of cfg) {
					if (item && typeof item === 'object' && typeof item.cron === 'string') {
						const cron = item.cron.trim();
						if (cron) schedules.push(cron);
					}
				}
			} else if (ev === 'pull_request' || ev === 'push' || ev === 'merge_group') {
				const f = emptyFilter();
				if (cfg && typeof cfg === 'object' && !Array.isArray(cfg)) {
					f.paths = toStringList(cfg.paths);
					f.pathsIgnore = toStringList(cfg['paths-ignore']);
					f.branches = toStringList(cfg.branches);
					f.branchesIgnore = toStringList(cfg['branches-ignore']);
					f.types = toStringList(cfg.types);
				}
				filters[ev] = f;
			}
		}
	}
	for (const ev of ['pull_request', 'push', 'merge_group']) {
		if (events.has(ev) && !(ev in filters)) filters[ev] = emptyFilter();
	}

	const jobs = new Map();
	if (doc.jobs && typeof doc.jobs === 'object' && !Array.isArray(doc.jobs)) {
		for (const [jobId, spec] of Object.entries(doc.jobs)) {
			if (!spec || typeof spec !== 'object' || Array.isArray(spec)) continue;
			const name = typeof spec.name === 'string' && spec.name.trim() ? spec.name.trim() : jobId;
			const cond = spec.if !== undefined && spec.if !== null ? normalizeScalar(spec.if) : null;
			const uses = typeof spec.uses === 'string' ? spec.uses.trim() : null;
			const defaultDir =
				spec.defaults &&
				typeof spec.defaults === 'object' &&
				spec.defaults.run &&
				typeof spec.defaults.run === 'object' &&
				typeof spec.defaults.run['working-directory'] === 'string'
					? spec.defaults.run['working-directory'].trim()
					: null;
			const steps = [];
			if (Array.isArray(spec.steps)) {
				spec.steps.forEach((step, index) => {
					if (!step || typeof step !== 'object') return;
					const sName = typeof step.name === 'string' && step.name.trim() ? step.name.trim() : null;
					const sRun = typeof step.run === 'string' ? firstNonEmptyLine(step.run) : null;
					const sRunFull = typeof step.run === 'string' ? step.run : null;
					const sUses = typeof step.uses === 'string' ? step.uses.trim() : null;
					const sIf = step.if !== undefined && step.if !== null ? normalizeScalar(step.if) : null;
					const workingDir =
						typeof step['working-directory'] === 'string'
							? step['working-directory'].trim()
							: defaultDir;
					const label = sName || sRun || sUses || `step-${index}`;
					steps.push({
						index,
						name: sName,
						run: sRun,
						runFull: sRunFull,
						uses: sUses,
						label,
						if: sIf,
						workingDir,
					});
				});
			}
			jobs.set(jobId, { id: jobId, name, if: cond, uses, steps });
		}
	}
	return { events, schedules, filters, jobs };
}

// --- Zero-dependency fallback parser ---

function stripComment(value) {
	let quote = null;
	for (let i = 0; i < value.length; i++) {
		const ch = value[i];
		if (quote === "'") {
			if (ch === "'") {
				if (value[i + 1] === "'") i++;
				else quote = null;
			}
		} else if (quote === '"') {
			if (ch === '\\') i++;
			else if (ch === '"') quote = null;
		} else if (ch === "'" || ch === '"') {
			quote = ch;
		} else if (ch === '#' && (i === 0 || /\s/.test(value[i - 1]))) {
			return value.slice(0, i).trim();
		}
	}
	return value.trim();
}

function unquote(raw) {
	const text = raw.trim();
	if (text.length >= 2 && text.startsWith("'") && text.endsWith("'"))
		return text.slice(1, -1).replaceAll("''", "'");
	if (text.length >= 2 && text.startsWith('"') && text.endsWith('"')) {
		try {
			return JSON.parse(text);
		} catch {
			return text.slice(1, -1);
		}
	}
	return text;
}

function indentOf(line) {
	let n = 0;
	while (n < line.length && line[n] === ' ') n++;
	return n;
}

function splitTopLevel(inner, sep = ',') {
	const items = [];
	let quote = null;
	let depth = 0;
	let start = 0;
	for (let i = 0; i <= inner.length; i++) {
		const ch = inner[i];
		if (quote === "'") {
			if (ch === "'") {
				if (inner[i + 1] === "'") i++;
				else quote = null;
			}
		} else if (quote === '"') {
			if (ch === '\\') i++;
			else if (ch === '"') quote = null;
		} else if (ch === "'" || ch === '"') {
			quote = ch;
		} else if (ch === '[' || ch === '{') {
			depth++;
		} else if (ch === ']' || ch === '}') {
			depth--;
		} else if ((ch === sep && depth === 0) || i === inner.length) {
			const part = inner.slice(start, i).trim();
			if (part) items.push(part);
			start = i + 1;
		}
	}
	return items;
}

/** Parse a YAML flow value (`[a, b]`, `{ k: v }`, or scalar). */
function parseFlowValue(raw) {
	const text = raw.trim();
	if (text.startsWith('[') && text.endsWith(']')) {
		return splitTopLevel(text.slice(1, -1), ',').map(parseFlowValue);
	}
	if (text.startsWith('{') && text.endsWith('}')) {
		const obj = {};
		for (const pair of splitTopLevel(text.slice(1, -1), ',')) {
			let quote = null;
			let colon = -1;
			for (let i = 0; i < pair.length; i++) {
				const ch = pair[i];
				if (quote === "'") {
					if (ch === "'") {
						if (pair[i + 1] === "'") i++;
						else quote = null;
					}
				} else if (quote === '"') {
					if (ch === '\\') i++;
					else if (ch === '"') quote = null;
				} else if (ch === "'" || ch === '"') {
					quote = ch;
				} else if (ch === ':' && (i + 1 === pair.length || /\s/.test(pair[i + 1]))) {
					colon = i;
					break;
				}
			}
			if (colon < 0) continue;
			const key = unquote(pair.slice(0, colon));
			const valRaw = pair.slice(colon + 1).trim();
			obj[key] = valRaw ? parseFlowValue(valRaw) : null;
		}
		return obj;
	}
	return unquote(text);
}

function mapEntries(lines, indent) {
	const found = [];
	const keyRe = new RegExp(`^ {${indent}}(?:'([^']+)'|"([^"]+)"|([\\w.-]+)):(?:\\s(.*))?$`);
	const seqAtIndentRe = new RegExp(`^ {${indent}}-(?:\\s|$)`);
	const siblingRe = new RegExp(`^ {${indent}}[^\\s#]`);
	for (const line of lines) {
		if (/^\s*(#.*)?$/.test(line)) {
			if (found.length > 0) found.at(-1).lines.push(line);
			continue;
		}
		const match = keyRe.exec(line);
		if (match) {
			const key = match[1] ?? match[2] ?? match[3];
			found.push({ key, value: stripComment(match[4] ?? ''), lines: [] });
		} else if (seqAtIndentRe.test(line) && found.length > 0 && found.at(-1).value === '') {
			// Zero-indent YAML sequence under a mapping key (valid YAML, e.g. `steps:\n    - name: ...`).
			found.at(-1).lines.push(line);
		} else if (siblingRe.test(line)) {
			if (found.length > 0 && /^[>|][+-]?\d*$/.test(found.at(-1).value))
				found.at(-1).lines.push(line);
		} else if (found.length > 0) {
			found.at(-1).lines.push(line);
		}
	}
	return found;
}

function readScalar(entry) {
	if (!entry) return null;
	if (/^[>|][+-]?\d*$/.test(entry.value)) {
		const nonEmpty = entry.lines.filter((l) => !/^\s*$/.test(l));
		if (nonEmpty.length === 0) return '';
		const minIndent = Math.min(...nonEmpty.map(indentOf));
		return entry.lines
			.map((l) => l.slice(Math.min(l.length, minIndent)).trim())
			.filter(Boolean)
			.join(' ');
	}
	const extra = entry.lines.map((l) => stripComment(l)).filter((l) => l.length > 0);
	if (extra.length > 0) {
		const parts = entry.value ? [entry.value, ...extra] : extra;
		return unquote(parts.join(' '));
	}
	return unquote(entry.value);
}

function readFirstLine(entry) {
	if (!entry) return null;
	if (/^[>|][+-]?\d*$/.test(entry.value)) {
		for (const line of entry.lines) {
			const trimmed = line.trim();
			if (trimmed) return trimmed;
		}
		return '';
	}
	return readScalar(entry);
}

function readList(entry) {
	if (!entry) return null;
	if (entry.value) {
		const parsed = parseFlowValue(entry.value);
		return Array.isArray(parsed) ? parsed.map(String) : [String(parsed)];
	}
	const items = [];
	for (const line of entry.lines) {
		if (/^\s*(#.*)?$/.test(line)) continue;
		const match = /^\s*-\s+(.*)$/.exec(line);
		if (match) items.push(unquote(stripComment(match[1])));
	}
	return items;
}

function parseTriggersFallback(onEntry) {
	const events = new Set();
	const schedules = [];
	const filters = {};
	if (!onEntry) return { events, schedules, filters };

	if (onEntry.value) {
		const parsed = parseFlowValue(onEntry.value);
		if (typeof parsed === 'string') events.add(parsed);
		else if (Array.isArray(parsed)) for (const item of parsed) events.add(String(item));
		else if (parsed && typeof parsed === 'object') {
			return normalizeParsedObject({ on: parsed, jobs: {} });
		}
	} else {
		const firstContent = onEntry.lines.find((l) => !/^\s*(#.*)?$/.test(l));
		if (firstContent) {
			const childIndent = indentOf(firstContent);
			if (/^\s*-\s+/.test(firstContent)) {
				for (const name of readList(onEntry) ?? []) events.add(name);
			} else {
				for (const ev of mapEntries(onEntry.lines, childIndent)) {
					events.add(ev.key);
					if (ev.key === 'schedule') {
						if (ev.value) {
							const parsed = parseFlowValue(ev.value);
							if (Array.isArray(parsed)) {
								for (const item of parsed)
									if (item && typeof item === 'object' && typeof item.cron === 'string')
										schedules.push(item.cron.trim());
							}
						} else {
							for (const line of ev.lines) {
								const cron = /^\s*(?:-\s+)?cron:\s*(.+)$/.exec(line);
								if (cron) {
									const expr = unquote(stripComment(cron[1]));
									if (expr) schedules.push(expr);
								}
							}
						}
						continue;
					}
					if (ev.key === 'pull_request' || ev.key === 'push' || ev.key === 'merge_group') {
						const f = emptyFilter();
						if (ev.value) {
							const parsed = parseFlowValue(ev.value);
							if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
								f.paths = toStringList(parsed.paths);
								f.pathsIgnore = toStringList(parsed['paths-ignore']);
								f.branches = toStringList(parsed.branches);
								f.branchesIgnore = toStringList(parsed['branches-ignore']);
								f.types = toStringList(parsed.types);
							}
						} else {
							const innerFirst = ev.lines.find((l) => !/^\s*(#.*)?$/.test(l));
							if (innerFirst) {
								const inner = new Map(
									mapEntries(ev.lines, indentOf(innerFirst)).map((entry) => [entry.key, entry])
								);
								f.paths = inner.has('paths') ? readList(inner.get('paths')) : null;
								f.pathsIgnore = inner.has('paths-ignore')
									? readList(inner.get('paths-ignore'))
									: null;
								f.branches = inner.has('branches') ? readList(inner.get('branches')) : null;
								f.branchesIgnore = inner.has('branches-ignore')
									? readList(inner.get('branches-ignore'))
									: null;
								f.types = inner.has('types') ? readList(inner.get('types')) : null;
							}
						}
						filters[ev.key] = f;
					}
				}
			}
		}
	}
	for (const ev of ['pull_request', 'push', 'merge_group']) {
		if (events.has(ev) && !(ev in filters)) filters[ev] = emptyFilter();
	}
	return { events, schedules, filters };
}

function parseStepsFallback(stepsEntry) {
	if (!stepsEntry) return [];
	const firstItem = stepsEntry.lines.find((l) => /^\s*-(?:\s|$)/.test(l));
	if (!firstItem) return [];
	const dashIndent = indentOf(firstItem);
	const itemRe = new RegExp(`^ {${dashIndent}}-(?: (.*))?$`);
	const rawItems = [];
	for (const line of stepsEntry.lines) {
		const match = itemRe.exec(line);
		if (match) {
			rawItems.push(match[1] ? [`${' '.repeat(dashIndent + 2)}${match[1]}`] : []);
		} else if (rawItems.length > 0) {
			rawItems.at(-1).push(line);
		}
	}
	return rawItems.map((itemLines, index) => {
		const firstKeyLine = itemLines.find((l) => !/^\s*(#.*)?$/.test(l));
		const keyIndent = firstKeyLine ? indentOf(firstKeyLine) : dashIndent + 2;
		const fields = new Map(mapEntries(itemLines, keyIndent).map((entry) => [entry.key, entry]));
		const name = fields.has('name') ? readScalar(fields.get('name')) : null;
		const run = fields.has('run') ? readFirstLine(fields.get('run')) : null;
		const runFull = fields.has('run') ? readScalar(fields.get('run')) : null;
		const uses = fields.has('uses') ? readScalar(fields.get('uses')) : null;
		const cond = fields.has('if') ? readScalar(fields.get('if')) : null;
		const workingDir = fields.has('working-directory')
			? readScalar(fields.get('working-directory'))
			: null;
		const label = name || run || uses || `step-${index}`;
		return { index, name, run, runFull, uses, label, if: cond, workingDir };
	});
}

/** Zero-dependency fallback workflow parser (exported for direct regression tests). */
export function parseWorkflowFallback(text) {
	const lines = text.replaceAll('\r\n', '\n').split('\n');
	const top = mapEntries(lines, 0);
	const findTop = (key) => top.find((entry) => entry.key === key);
	const { events, schedules, filters } = parseTriggersFallback(findTop('on'));
	const jobs = new Map();
	const jobsEntry = findTop('jobs');
	if (jobsEntry) {
		const firstJob = jobsEntry.lines.find((l) => !/^\s*(#.*)?$/.test(l));
		if (firstJob) {
			const jobIndent = indentOf(firstJob);
			for (const jobEntry of mapEntries(jobsEntry.lines, jobIndent)) {
				const firstField = jobEntry.lines.find((l) => !/^\s*(#.*)?$/.test(l));
				const fields = firstField
					? new Map(
							mapEntries(jobEntry.lines, indentOf(firstField)).map((entry) => [entry.key, entry])
						)
					: new Map();
				const name = fields.has('name') ? readScalar(fields.get('name')) : jobEntry.key;
				const cond = fields.has('if') ? readScalar(fields.get('if')) : null;
				const uses = fields.has('uses') ? readScalar(fields.get('uses')) : null;
				const steps = parseStepsFallback(fields.get('steps'));
				jobs.set(jobEntry.key, {
					id: jobEntry.key,
					name: name || jobEntry.key,
					if: cond,
					uses,
					steps,
				});
			}
		}
	}
	return { events, schedules, filters, jobs };
}

/** Parse one workflow YAML file into `{ events, schedules, filters, jobs }`. */
export function parseWorkflow(text) {
	if (yamlLib) {
		const doc = yamlLib.parseDocument(text, { strict: true, uniqueKeys: true });
		if (doc.errors.length > 0 || !yamlLib.isMap(doc.contents)) {
			const msg = doc.errors[0]?.message?.split('\n')[0] ?? 'not a YAML mapping';
			return { parseError: msg, events: new Set(), schedules: [], filters: {}, jobs: new Map() };
		}
		const value = doc.toJS();
		if (!value || typeof value !== 'object' || Array.isArray(value)) {
			return {
				parseError: 'not a YAML mapping',
				events: new Set(),
				schedules: [],
				filters: {},
				jobs: new Map(),
			};
		}
		return normalizeParsedObject(value);
	}
	return parseWorkflowFallback(text);
}

// ---------------------------------------------------------------------------------------------
// Path, ignore, and types narrowing detection

export function globToRegex(pattern) {
	let out = '^';
	for (let i = 0; i < pattern.length; ) {
		if (pattern.startsWith('**/', i) && (i === 0 || pattern[i - 1] === '/')) {
			out += '(?:.*/)?';
			i += 3;
		} else if (pattern.startsWith('**', i)) {
			out += '.*';
			i += 2;
		} else if (pattern[i] === '*') {
			out += '[^/]*';
			i++;
		} else if (pattern[i] === '?') {
			out += '[^/]';
			i++;
		} else {
			out += pattern[i].replace(/[.+^${}()|[\]\\]/g, '\\$&');
			i++;
		}
	}
	return new RegExp(`${out}$`);
}

/**
 * Sound, conservative subsumption: returns true ONLY when `broader` provably matches every path
 * `narrower` can match. Never uses sample paths.
 */
export function patternSubsumes(broader, narrower) {
	if (broader === narrower) return true;
	if (broader === '**' || broader === '**/*') return true;
	// If narrower is a concrete literal path (no wildcards), regex match against broader is exact.
	if (!/[*?]/.test(narrower)) return globToRegex(broader).test(narrower);
	// If broader is `<literal-prefix>/**` with no wildcards in its prefix, it subsumes any pattern
	// strictly rooted under `<literal-prefix>/` (or identical to `<literal-prefix>`).
	if (broader.endsWith('/**')) {
		const prefix = broader.slice(0, -3);
		if (!/[*?]/.test(prefix) && (narrower === prefix || narrower.startsWith(`${prefix}/`))) {
			return true;
		}
	}
	return false;
}

/** Whether `after` narrows a `paths` / `branches` inclusion list compared to `before`. */
export function describePathNarrowing(before, after, label = 'paths') {
	if (before === null && after === null) return null;
	if (before === null && after !== null) return `added ${label} filter`;
	if (before !== null && after === null) return null;
	if (before.length === after.length && before.every((item, idx) => item === after[idx]))
		return null;

	const beforePos = before.filter((p) => !p.startsWith('!'));
	const beforeNeg = before.filter((p) => p.startsWith('!')).map((p) => p.slice(1));
	const afterNeg = after.filter((p) => p.startsWith('!')).map((p) => p.slice(1));

	for (const neg of afterNeg) {
		if (!beforeNeg.some((oldNeg) => patternSubsumes(oldNeg, neg)))
			return `narrowed ${label} by adding negation "!${neg}"`;
	}

	for (const pos of beforePos) {
		let coveringIndex = -1;
		for (let i = after.length - 1; i >= 0; i--) {
			if (!after[i].startsWith('!') && patternSubsumes(after[i], pos)) {
				coveringIndex = i;
				break;
			}
		}
		if (coveringIndex < 0) return `narrowed ${label} by removing "${pos}"`;
		const beforeIdx = before.lastIndexOf(pos);
		const beforeNegAfter = before
			.slice(beforeIdx + 1)
			.filter((p) => p.startsWith('!'))
			.map((p) => p.slice(1));
		const afterNegAfter = after
			.slice(coveringIndex + 1)
			.filter((p) => p.startsWith('!'))
			.map((p) => p.slice(1));
		for (const neg of afterNegAfter) {
			if (!beforeNegAfter.some((oldNeg) => patternSubsumes(oldNeg, neg)))
				return `narrowed ${label} by negating "!${neg}" after "${pos}"`;
		}
	}
	return null;
}

/**
 * Whether `after` narrows a `paths-ignore` / `branches-ignore` list (ignores more paths than
 * `before`, including removing a `!` re-inclusion or placing a positive ignore after one).
 */
export function describeIgnoreNarrowing(before, after, label) {
	if (after === null) return null;
	const old = before ?? [];
	if (old.length === after.length && old.every((item, idx) => item === after[idx])) return null;

	const afterPos = after.filter((p) => !p.startsWith('!'));

	// 1. Any positive ignore pattern in `after` not already covered by a positive ignore in `before`.
	for (const pattern of afterPos) {
		let oldCoverIdx = -1;
		for (let i = old.length - 1; i >= 0; i--) {
			if (!old[i].startsWith('!') && patternSubsumes(old[i], pattern)) {
				oldCoverIdx = i;
				break;
			}
		}
		if (oldCoverIdx < 0) return `narrowed trigger by adding ${label} "${pattern}"`;
		// If `old` re-included part of `pattern` with a `!` after oldCoverIdx, verify `after` still does.
		const oldReincAfter = old
			.slice(oldCoverIdx + 1)
			.filter((p) => p.startsWith('!'))
			.map((p) => p.slice(1));
		const afterIdx = after.lastIndexOf(pattern);
		const afterReincAfter = after
			.slice(afterIdx + 1)
			.filter((p) => p.startsWith('!'))
			.map((p) => p.slice(1));
		for (const reinc of oldReincAfter) {
			if (!afterReincAfter.some((kept) => patternSubsumes(kept, reinc)))
				return `narrowed trigger by overriding ${label} re-inclusion "!${reinc}"`;
		}
	}

	// 2. Any `!` re-inclusion in `before` removed from `after` while an ignore still matches it.
	for (let i = 0; i < old.length; i++) {
		if (!old[i].startsWith('!')) continue;
		const reinc = old[i].slice(1);
		// Only matters if some positive ignore in `after` could exclude `reinc`.
		if (afterPos.length === 0) continue;
		let afterReincIdx = -1;
		for (let j = after.length - 1; j >= 0; j--) {
			if (after[j].startsWith('!') && patternSubsumes(after[j].slice(1), reinc)) {
				afterReincIdx = j;
				break;
			}
		}
		if (afterReincIdx < 0) return `narrowed trigger by removing ${label} re-inclusion "!${reinc}"`;
		// If a positive ignore appears AFTER afterReincIdx that did not follow `old[i]` in `before`.
		const oldPosAfter = old.slice(i + 1).filter((p) => !p.startsWith('!'));
		const afterPosAfter = after.slice(afterReincIdx + 1).filter((p) => !p.startsWith('!'));
		for (const pos of afterPosAfter) {
			if (!oldPosAfter.some((prev) => patternSubsumes(prev, pos)))
				return `narrowed trigger by ignoring "${pos}" after ${label} "!${reinc}"`;
		}
	}
	return null;
}

/** Whether `after` narrows a `types:` activity list compared to `before` (or GitHub's default). */
export function describeTypesNarrowing(before, after, trigger) {
	if (after === null) return null;
	const base = before ?? DEFAULT_TYPES[trigger] ?? null;
	if (base === null) return `added ${trigger}.types filter`;
	const afterSet = new Set(after);
	for (const type of base) {
		if (!afterSet.has(type)) return `narrowed ${trigger}.types by removing "${type}"`;
	}
	return null;
}

// ---------------------------------------------------------------------------------------------
// Event-condition predicate evaluation (distinguishes widening/restoration from narrowing)

function normalizeExpr(expr) {
	if (!expr) return null;
	return expr
		.trim()
		.replace(/^\$\{\{\s*([\s\S]*?)\s*\}\}$/, '$1')
		.replace(/\s+/g, ' ')
		.trim();
}

const MAX_OPAQUE_ATOMS = 6;
const EV_EQ_RE = new RegExp(
	String.raw`^(?:${EV_NAME_ACCESS}\s*(==|!=)\s*['"]([^'"]*)['"]|['"]([^'"]*)['"]\s*(==|!=)\s*${EV_NAME_ACCESS})$`,
	'i'
);
const SCHED_EQ_RE = new RegExp(
	String.raw`^(?:${SCHED_ACCESS}\s*(==|!=)\s*['"]([^'"]*)['"]|['"]([^'"]*)['"]\s*(==|!=)\s*${SCHED_ACCESS})$`,
	'i'
);
const STATUS_FN_RE = /\b(?:always|failure|cancelled|success)\s*\(\s*\)/i;
const STATUS_NODES = {
	'always()': { op: 'const', value: true },
	'success()': { op: 'opaque', name: '__status_success__' },
	'failure()': { op: 'opaque', name: '__status_failure__' },
	'cancelled()': { op: 'opaque', name: '__status_cancelled__' },
};

function scanAtom(norm, start) {
	let i = start;
	let quote = null;
	let paren = 0;
	let bracket = 0;
	let hasCmp = false;
	while (i < norm.length) {
		const ch = norm[i];
		if (quote === "'") {
			if (ch === "'" && norm[i + 1] === "'") i++;
			else if (ch === "'") quote = null;
		} else if (quote === '"') {
			if (ch === '\\') i++;
			else if (ch === '"') quote = null;
		} else if (ch === "'" || ch === '"') quote = ch;
		else if (ch === '(') paren++;
		else if (ch === ')') {
			if (paren === 0) break;
			paren--;
		} else if (ch === '[') bracket++;
		else if (ch === ']') bracket = Math.max(0, bracket - 1);
		else if (paren === 0 && (norm.startsWith('&&', i) || norm.startsWith('||', i))) break;
		else if (
			paren === 0 &&
			bracket === 0 &&
			(norm.startsWith('==', i) || norm.startsWith('!=', i) || ch === '<' || ch === '>')
		) {
			hasCmp = true;
		}
		i++;
	}
	return { end: i, hasCmp };
}

function stripQuoted(text) {
	return text.replace(/'(?:''|[^'])*'|"(?:\\[\s\S]|[^"\\])*"/g, '');
}

/**
 * Parse a GitHub Actions `if:` expression into a boolean AST over event/schedule predicates
 * and opaque non-event atoms, including GitHub Actions' implicit `success() && (...)` wrapper
 * when no status-check function is called. Returns `null` on dynamic event refs or bad syntax.
 */
function parseEventExpr(expr) {
	const norm = normalizeExpr(expr);
	if (!norm) return STATUS_NODES['success()'];

	const tokens = [];
	let i = 0;
	while (i < norm.length) {
		if (/\s/.test(norm[i])) {
			i++;
			continue;
		}
		if (norm.startsWith('&&', i) || norm.startsWith('||', i)) {
			tokens.push({ type: norm.slice(i, i + 2) });
			i += 2;
			continue;
		}
		if (norm[i] === '(' || norm[i] === ')') {
			tokens.push({ type: norm[i] });
			i++;
			continue;
		}
		if (norm[i] === '!' && norm[i + 1] !== '=') {
			// In GitHub Actions, `!` binds tighter than `==`/`!=`/`<`/`>`. Keep leading `!` inside
			// the atom when a top-level comparison follows so `!a == b` is not parsed as `!(a == b)`.
			let j = i;
			while (j < norm.length && (norm[j] === '!' || /\s/.test(norm[j]))) {
				if (norm[j] === '!' && norm[j + 1] === '=') break;
				j++;
			}
			if (j < norm.length && norm[j] !== '(') {
				const scanned = scanAtom(norm, j);
				if (scanned.hasCmp) {
					tokens.push({ type: 'ATOM', text: norm.slice(i, scanned.end).trim() });
					i = scanned.end;
					continue;
				}
			}
			tokens.push({ type: '!' });
			i++;
			continue;
		}
		const { end } = scanAtom(norm, i);
		tokens.push({ type: 'ATOM', text: norm.slice(i, end).trim() });
		i = end;
	}

	let pos = 0;
	let failed = false;
	let hasStatusFn = false;

	function makeAtom(text) {
		const lower = text.toLowerCase();
		if (STATUS_FN_RE.test(stripQuoted(text))) hasStatusFn = true;
		const statusKey = lower.replace(/\s+/g, '');
		if (Object.hasOwn(STATUS_NODES, statusKey)) return STATUS_NODES[statusKey];
		if (lower === 'true') return { op: 'const', value: true };
		if (lower === 'false') return { op: 'const', value: false };
		if (!EVENT_REF.test(text)) return { op: 'opaque', name: text };
		const evEq = EV_EQ_RE.exec(text);
		if (evEq) {
			return { op: 'ev', cmp: evEq[1] ?? evEq[4], value: (evEq[2] ?? evEq[3]).toLowerCase() };
		}
		const schedEq = SCHED_EQ_RE.exec(text);
		if (schedEq) {
			return { op: 'sched', cmp: schedEq[1] ?? schedEq[4], value: schedEq[2] ?? schedEq[3] };
		}
		failed = true;
		return { op: 'const', value: false };
	}

	function parseOr() {
		let left = parseAnd();
		while (pos < tokens.length && tokens[pos].type === '||') {
			pos++;
			left = { op: 'or', left, right: parseAnd() };
		}
		return left;
	}
	function parseAnd() {
		let left = parseUnary();
		while (pos < tokens.length && tokens[pos].type === '&&') {
			pos++;
			left = { op: 'and', left, right: parseUnary() };
		}
		return left;
	}
	function parseUnary() {
		if (pos < tokens.length && tokens[pos].type === '!') {
			pos++;
			return { op: 'not', arg: parseUnary() };
		}
		if (pos < tokens.length && tokens[pos].type === '(') {
			pos++;
			const inner = parseOr();
			if (pos < tokens.length && tokens[pos].type === ')') pos++;
			else failed = true;
			return inner;
		}
		if (pos < tokens.length && tokens[pos].type === 'ATOM') {
			return makeAtom(tokens[pos++].text);
		}
		failed = true;
		return { op: 'const', value: false };
	}

	const ast = parseOr();
	if (failed || pos !== tokens.length) return null;
	return hasStatusFn ? ast : { op: 'and', left: STATUS_NODES['success()'], right: ast };
}

function collectExprAtoms(ast, events, crons, opaques) {
	if (!ast) return;
	if (ast.op === 'ev') events.add(ast.value);
	else if (ast.op === 'sched' && ast.value) crons.add(ast.value);
	else if (ast.op === 'opaque') opaques.add(ast.name);
	else if (ast.op === 'not') collectExprAtoms(ast.arg, events, crons, opaques);
	else if (ast.op === 'and' || ast.op === 'or') {
		collectExprAtoms(ast.left, events, crons, opaques);
		collectExprAtoms(ast.right, events, crons, opaques);
	}
}

function evalExprAst(ast, ev, cron, opaqueVals) {
	switch (ast.op) {
		case 'const':
			return ast.value;
		case 'ev':
			return ast.cmp === '==' ? ev === ast.value : ev !== ast.value;
		case 'sched':
			return ast.cmp === '==' ? cron === ast.value : cron !== ast.value;
		case 'opaque':
			return opaqueVals.get(ast.name);
		case 'not':
			return !evalExprAst(ast.arg, ev, cron, opaqueVals);
		case 'and':
			return (
				evalExprAst(ast.left, ev, cron, opaqueVals) && evalExprAst(ast.right, ev, cron, opaqueVals)
			);
		case 'or':
			return (
				evalExprAst(ast.left, ev, cron, opaqueVals) || evalExprAst(ast.right, ev, cron, opaqueVals)
			);
		default:
			return false;
	}
}

/**
 * Whether changing `beforeIf` to `afterIf` is provably a widening/no-op (`beforeIf => afterIf`)
 * across every `(event, cron)` pair and every truth assignment to opaque non-event atoms.
 * Fails closed (`false`) on dynamic event expressions, syntax errors, or >6 distinct opaque atoms.
 */
export function isEventWideningOrSame(beforeIf, afterIf, workflowEvents = []) {
	if (normalizeExpr(beforeIf) === normalizeExpr(afterIf)) return true;
	const beforeAst = parseEventExpr(beforeIf);
	const afterAst = parseEventExpr(afterIf);
	if (!beforeAst || !afterAst) return false;

	const events = new Set([
		'pull_request',
		'merge_group',
		'push',
		'schedule',
		'workflow_dispatch',
		...[...workflowEvents].map((e) => e.toLowerCase()),
	]);
	const crons = new Set();
	const opaques = new Set();
	collectExprAtoms(beforeAst, events, crons, opaques);
	collectExprAtoms(afterAst, events, crons, opaques);

	let otherEvent = '__other_event__';
	while (events.has(otherEvent)) otherEvent += '_';
	events.add(otherEvent);
	let otherCron = '__other_cron__';
	while (crons.has(otherCron)) otherCron += '_';
	crons.add(otherCron);

	const opaqueList = [...opaques];
	if (opaqueList.length > MAX_OPAQUE_ATOMS) return false;

	const pairs = [];
	for (const ev of events) {
		if (ev === 'schedule') {
			for (const cron of crons) pairs.push([ev, cron]);
		} else {
			pairs.push([ev, '']);
		}
	}

	const combos = 1 << opaqueList.length;
	const opaqueVals = new Map();
	for (let mask = 0; mask < combos; mask++) {
		for (let bit = 0; bit < opaqueList.length; bit++) {
			opaqueVals.set(opaqueList[bit], Boolean((mask >> bit) & 1));
		}
		for (const [ev, cron] of pairs) {
			if (evalExprAst(beforeAst, ev, cron, opaqueVals)) {
				if (!evalExprAst(afterAst, ev, cron, opaqueVals)) return false;
			}
		}
	}
	return true;
}

// ---------------------------------------------------------------------------------------------
// Job, step, reusable-workflow, and lefthook command matching

function readHooksContext(root) {
	const scripts = {};
	const groups = {};
	if (!root) return { scripts, groups };
	try {
		const pkgPath = join(root, 'package.json');
		if (existsSync(pkgPath)) {
			const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
			if (pkg?.scripts && typeof pkg.scripts === 'object') {
				for (const [k, v] of Object.entries(pkg.scripts)) {
					if (typeof v === 'string') scripts[k] = v;
				}
			}
		}
	} catch {}
	for (const name of LEFTHOOK_FILES) {
		const lhPath = join(root, name);
		if (!existsSync(lhPath)) continue;
		try {
			const text = readFileSync(lhPath, 'utf8');
			if (yamlLib) {
				const parsed = yamlLib.parseDocument(text).toJS();
				if (parsed && typeof parsed === 'object') {
					for (const [group, spec] of Object.entries(parsed)) {
						if (!spec || typeof spec !== 'object') continue;
						const cmds = new Set();
						for (const key of ['commands', 'scripts']) {
							if (spec[key] && typeof spec[key] === 'object') {
								for (const cmdName of Object.keys(spec[key])) cmds.add(cmdName);
							}
						}
						if (Array.isArray(spec.jobs)) {
							for (const j of spec.jobs) {
								if (j && typeof j === 'object' && typeof j.name === 'string') cmds.add(j.name);
							}
						}
						if (cmds.size > 0) groups[group] = cmds;
					}
				}
			} else {
				const lines = text.replaceAll('\r\n', '\n').split('\n');
				for (const top of mapEntries(lines, 0)) {
					const cmds = new Set();
					const sub = mapEntries(top.lines, 2);
					for (const section of sub) {
						if (section.key === 'commands' || section.key === 'scripts') {
							for (const cmd of mapEntries(section.lines, 4)) cmds.add(cmd.key);
						} else if (section.key === 'jobs') {
							for (const line of section.lines) {
								const m = /^\s*(?:-\s+)?name:\s*(.+)$/.exec(line);
								if (m) cmds.add(unquote(stripComment(m[1])));
							}
						}
					}
					if (cmds.size > 0) groups[top.key] = cmds;
				}
			}
		} catch {}
		break;
	}
	return { scripts, groups };
}

function resolveStepHookGroup(step, hooks, depth = 0, commandText = step.runFull ?? step.run) {
	if (!commandText || (step.workingDir && !['.', './'].includes(step.workingDir))) return null;
	const direct = LEFTHOOK_RUN.exec(commandText);
	if (direct) return direct[1];
	if (depth >= 4) return null;
	for (const line of commandText.replaceAll('\r\n', '\n').split('\n')) {
		const call = SCRIPT_CALL.exec(line.trim());
		if (call && hooks.scripts[call[1]]) {
			const nested = resolveStepHookGroup(step, hooks, depth + 1, hooks.scripts[call[1]]);
			if (nested) return nested;
		}
	}
	return null;
}

function jobMatches(job, candidate) {
	if (candidate === job.id || candidate === job.name) return true;
	if (job.name.includes('${{')) {
		const escaped = job.name
			.split(MATRIX_EXPR)
			.map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
			.join('.+');
		if (new RegExp(`^${escaped}$`).test(candidate)) return true;
	}
	if (candidate.startsWith(`${job.name} (`) && candidate.endsWith(')')) return true;
	return false;
}

function stepMatches(step, candidate) {
	if (candidate === step.label || (step.name && candidate === step.name)) return true;
	if (step.run && (candidate === step.run || candidate === `Run ${step.run}`)) return true;
	if (step.uses && candidate === step.uses) return true;
	if (step.label.includes('${{')) {
		const escaped = step.label
			.split(MATRIX_EXPR)
			.map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
			.join('.+');
		if (new RegExp(`^${escaped}$`).test(candidate)) return true;
	}
	return false;
}

/** Expand a workflow's jobs, resolving local reusable workflow calls (`uses: ./.github/workflows/...`). */
function expandWorkflowJobs(wf, workflows, prefix = '', callers = [], depth = 0) {
	const out = [];
	for (const job of wf.jobs.values()) {
		const fullName = prefix ? `${prefix}${job.name}` : job.name;
		if (job.uses) {
			const cleaned = job.uses.replace(/^\.\//, '').split('@')[0];
			if (cleaned.startsWith(`${WORKFLOWS_DIR}/`) && depth < 2) {
				const calledFile = cleaned.slice(WORKFLOWS_DIR.length + 1);
				const calledWf = workflows.get(calledFile);
				if (calledWf) {
					const nextCallers = [...callers, { id: job.id, name: fullName }];
					out.push(
						...expandWorkflowJobs(calledWf, workflows, `${fullName} / `, nextCallers, depth + 1)
					);
				}
			}
			// Also keep the caller job itself (without steps) so `target.job` referencing the caller works.
			out.push({ ...job, name: fullName, callers, steps: [] });
			continue;
		}
		out.push({ ...job, name: fullName, callers });
	}
	return out;
}

/**
 * Whether a standing entry's `target` (`{ workflow, job?, check? }`) still exists in `workflows`.
 * Returns null when found, or a plain-English description of what is missing.
 */
export function findMissingTarget(target, workflows, hooks = { scripts: {}, groups: {} }) {
	const wf = workflows.get(target.workflow);
	if (!wf) return `workflow "${target.workflow}"`;

	const expandedJobs = expandWorkflowJobs(wf, workflows);
	let candidateJobs = expandedJobs;
	if (target.job !== undefined) {
		candidateJobs = expandedJobs.filter(
			(job) =>
				jobMatches(job, target.job) || job.callers.some((caller) => jobMatches(caller, target.job))
		);
		if (candidateJobs.length === 0) return `job "${target.job}" in ${target.workflow}`;
	}

	if (target.check !== undefined) {
		const check = target.check;
		const prefix = `${target.workflow} / `;
		if (check.startsWith(prefix)) {
			const parts = check.slice(prefix.length).split(' / ');
			// Support `<workflow> / <job> / <step>`, `<workflow> / <job> / <step> / <command>`,
			// and reusable-workflow `<workflow> / <caller> / <callee> / <step>[ / <command>]`.
			let matched = false;
			for (let jobEnd = 1; jobEnd < parts.length; jobEnd++) {
				const jobPart = parts.slice(0, jobEnd).join(' / ');
				const rest = parts.slice(jobEnd);
				if (rest.length < 1 || rest.length > 2) continue;
				const [stepPart, cmdPart] = rest;
				const jobsHere = candidateJobs.filter((job) => jobMatches(job, jobPart));
				for (const job of jobsHere) {
					for (const step of job.steps) {
						if (!stepMatches(step, stepPart)) continue;
						if (cmdPart === undefined) {
							matched = true;
							break;
						}
						const group = resolveStepHookGroup(step, hooks);
						if (group && hooks.groups[group]?.has(cmdPart)) {
							matched = true;
							break;
						}
					}
					if (matched) break;
				}
				if (matched) break;
			}
			if (!matched) return `check "${check}" in ${target.workflow}`;
			return null;
		}
		const foundStep = candidateJobs.some((job) =>
			job.steps.some((step) => stepMatches(step, check))
		);
		if (!foundStep)
			return `check "${check}" in ${target.job ? `${target.workflow} / ${target.job}` : target.workflow}`;
	}
	return null;
}

// ---------------------------------------------------------------------------------------------
// Reading workflows from disk (the merge base's are read by gate-decisions-base.mjs)

export function readCurrentWorkflows(root) {
	const dir = join(root, WORKFLOWS_DIR);
	const map = new Map();
	if (!existsSync(dir)) return map;
	const dirStat = lstatSync(dir);
	if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return map;
	for (const name of readdirSync(dir).sort()) {
		if (!WORKFLOW_FILE.test(name)) continue;
		const full = join(dir, name);
		const st = lstatSync(full);
		if (st.isSymbolicLink() || !st.isFile()) continue;
		map.set(name, parseWorkflow(readFileSync(full, 'utf8')));
	}
	return map;
}

// ---------------------------------------------------------------------------------------------
// Main workflow guard checks

function coversWorkflowNarrowing(entry, file, allowedKinds) {
	return (
		allowedKinds.includes(entry.kind) &&
		entry.target?.workflow === file &&
		entry.target?.job === undefined &&
		entry.target?.check === undefined
	);
}

function stepMatchesTargetCheck(file, job, step, check) {
	const prefix = `${file} / `;
	if (check.startsWith(prefix)) {
		const parts = check.slice(prefix.length).split(' / ');
		if (parts.length !== 2) return false;
		return jobMatches(job, parts[0]) && stepMatches(step, parts[1]);
	}
	return stepMatches(step, check);
}

/**
 * Scope-accurate coverage check:
 * - Workflow-level entry (no job, no check) covers workflow, job, and step changes in `file`.
 * - Job-level entry (job set, no check) covers job-level and step-level changes in that job.
 * - Check/step-level entry (check set) covers ONLY that matching step, never a job-level `if:` or
 *   a sibling step!
 */
function coversJobNarrowing(entry, file, job, step, allowedKinds) {
	if (!allowedKinds.includes(entry.kind) || entry.target?.workflow !== file) return false;
	if (entry.target.check !== undefined) {
		if (!step) return false;
		if (entry.target.job !== undefined && !jobMatches(job, entry.target.job)) return false;
		return stepMatchesTargetCheck(file, job, step, entry.target.check);
	}
	if (entry.target.job === undefined) return true;
	return jobMatches(job, entry.target.job);
}

function checkScheduleExpr(file, where, expr, schedules, problems) {
	if (!expr) return;
	if (SCHEDULE_EVENT_EQ.test(expr) && schedules.length === 0) {
		problems.push(
			`${WORKFLOWS_DIR}/${file}: ${where} restricts to the schedule event, but ${file} has no on.schedule trigger`
		);
	}
	for (const match of expr.matchAll(SCHEDULE_CRON_EQ)) {
		const cron = match[1] ?? match[2];
		if (!schedules.includes(cron)) {
			problems.push(
				`${WORKFLOWS_DIR}/${file}: ${where} names schedule "${cron}", which is not in ${file}'s on.schedule (${schedules.join(', ') || 'none'})`
			);
		}
	}
}

/**
 * The key each step is matched by across the base and current workflow: its name, first run line
 * or `uses`, with the occurrence number appended when an earlier step in the job has the same key.
 * Two unnamed steps that use one action (queue.yml's two checkouts) would otherwise both match the
 * first, and the second's condition would read as a narrowing of the first's. The separator is a
 * NUL, which no step name or YAML line holds, so a step really named "Build #2" stays its own key.
 */
function stepKeys(steps) {
	const seen = new Map();
	return steps.map((s) => {
		const key = s.name ?? s.run ?? s.uses ?? String(s.index);
		const n = (seen.get(key) ?? 0) + 1;
		seen.set(key, n);
		return n === 1 ? key : `${key}\u0000${n}`;
	});
}

export function checkWorkflowsAndEntries({
	root = null,
	currentWorkflows,
	baseWorkflows,
	standingEntries,
	addedFiles,
	proveMoves = null,
}) {
	const problems = [];
	const newlyAdded = standingEntries.filter(({ file }) => addedFiles.has(file));
	const hooks = readHooksContext(root);

	// 0. Fail closed on any workflow YAML that could not be parsed strictly.
	for (const [file, wf] of currentWorkflows) {
		if (wf.parseError) {
			problems.push(`${WORKFLOWS_DIR}/${file}: unreadable workflow YAML (${wf.parseError})`);
		}
	}

	// 1. Standing entries: schedule validity (`moved-to-daily`) and target existence (Rules 3 & 4).
	for (const { file, entry } of standingEntries) {
		if (!['trigger-narrowed', 'moved-to-daily', 'kept', 'restored', 'retired'].includes(entry.kind))
			continue;
		const wf = currentWorkflows.get(entry.target.workflow);
		if (entry.kind === 'moved-to-daily') {
			if (!wf) {
				problems.push(
					`${file}: standing moved-to-daily entry names workflow "${entry.target.workflow}", which is not in ${WORKFLOWS_DIR}/; replace it (--replaces ${entry.id})`
				);
				continue;
			}
			if (!wf.schedules.includes(entry.schedule)) {
				problems.push(
					`${file}: moved-to-daily names schedule "${entry.schedule}", which ${entry.target.workflow} does not have in on.schedule (${wf.schedules.join(', ') || 'none'})`
				);
			}
		}
		if (entry.kind !== 'retired') {
			const missing = findMissingTarget(entry.target, currentWorkflows, hooks);
			if (missing) {
				problems.push(
					`${file}: standing ${entry.kind} entry names ${missing}, which is no longer present; replace it (--replaces ${entry.id}) with the new name or a retired entry`
				);
			}
		}
	}

	// 2. Always verify schedule references on ALL current workflows (catches cron removal leaving
	//    an unchanged job pointing at a deleted cron, as well as newly added jobs/steps).
	for (const [file, after] of currentWorkflows) {
		if (after.parseError) continue;
		for (const [jobId, job] of after.jobs) {
			const jobIf = normalizeExpr(job.if);
			if (jobIf && EVENT_REF.test(jobIf))
				checkScheduleExpr(file, `job "${jobId}"`, jobIf, after.schedules, problems);
			for (const step of job.steps) {
				const stepIf = normalizeExpr(step.if);
				if (stepIf && EVENT_REF.test(stepIf))
					checkScheduleExpr(
						file,
						`job "${jobId}" step "${step.label}"`,
						stepIf,
						after.schedules,
						problems
					);
			}
		}
	}

	if (!baseWorkflows) return problems;

	// 3. Compare workflows against merge base (Rule 1).
	for (const [file, before] of baseWorkflows) {
		const after = currentWorkflows.get(file);
		if (!after) {
			const covered = newlyAdded.some(({ entry }) =>
				coversWorkflowNarrowing(entry, file, ['retired'])
			);
			if (!covered) {
				problems.push(
					`${WORKFLOWS_DIR}/${file}: workflow removed with no retired gate decision entry; record one with \`node scripts/gate-decisions.mjs add retired --workflow ${file} ...\``
				);
			}
			continue;
		}
		if (after.parseError || before.parseError) continue;

		// 3a. Removed `on:` events or removed `on.schedule` crons.
		for (const ev of before.events) {
			if (after.events.has(ev)) continue;
			const allowed =
				(ev === 'pull_request' || ev === 'merge_group') && after.events.has('schedule')
					? ['trigger-narrowed', 'moved-to-daily', 'retired']
					: ['trigger-narrowed', 'retired'];
			const covered = newlyAdded.some(({ entry }) => coversWorkflowNarrowing(entry, file, allowed));
			if (!covered) {
				problems.push(
					`${WORKFLOWS_DIR}/${file}: removed event "${ev}" from on: with no gate decision entry; record one with \`node scripts/gate-decisions.mjs add trigger-narrowed --workflow ${file} ...\``
				);
			}
		}
		if (before.events.has('schedule') && after.events.has('schedule')) {
			for (const cron of before.schedules) {
				if (after.schedules.includes(cron)) continue;
				const covered = newlyAdded.some(({ entry }) =>
					coversWorkflowNarrowing(entry, file, ['trigger-narrowed', 'retired'])
				);
				if (!covered) {
					problems.push(
						`${WORKFLOWS_DIR}/${file}: removed schedule "${cron}" from on.schedule with no gate decision entry; record one with \`node scripts/gate-decisions.mjs add trigger-narrowed --workflow ${file} ...\``
					);
				}
			}
		}

		// 3b. Narrowed `paths`, `paths-ignore`, `branches`, `branches-ignore`, `types`. An archived
		//     feature's old scenarios glob dropped from pull_request and push is no narrowing once
		//     git proves its move (`proveMoves`, #4961); an unproved one says why.
		const proofs = proveMoves?.(file, before, after) ?? new Map();
		const explain = (reason) => {
			const proof = proofs.get(/by removing "([^"]+)"$/.exec(reason ?? '')?.[1]);
			return proof && !proof.proved
				? `${reason} (archive move not proved: ${proof.reason})`
				: reason;
		};
		for (const trigger of ['pull_request', 'push', 'merge_group']) {
			if (!before.events.has(trigger) || !after.events.has(trigger)) continue;
			const bf = before.filters[trigger] ?? emptyFilter();
			const af = after.filters[trigger] ?? emptyFilter();
			const kept = bf.paths?.filter((p) => trigger === 'merge_group' || !proofs.get(p)?.proved);
			const checks = [
				explain(describePathNarrowing(kept ?? null, af.paths, `${trigger}.paths`)),
				describeIgnoreNarrowing(bf.pathsIgnore, af.pathsIgnore, `${trigger}.paths-ignore`),
				describePathNarrowing(bf.branches, af.branches, `${trigger}.branches`),
				describeIgnoreNarrowing(bf.branchesIgnore, af.branchesIgnore, `${trigger}.branches-ignore`),
				describeTypesNarrowing(bf.types, af.types, trigger),
			];
			for (const reason of checks) {
				if (!reason) continue;
				const covered = newlyAdded.some(({ entry }) =>
					coversWorkflowNarrowing(entry, file, ['trigger-narrowed', 'retired'])
				);
				if (!covered) {
					problems.push(
						`${WORKFLOWS_DIR}/${file}: ${reason} with no gate decision entry; record one with \`node scripts/gate-decisions.mjs add trigger-narrowed --workflow ${file} ...\``
					);
				}
			}
		}

		// 3c. Added/tightened event condition on an existing job or step (including renamed job/step).
		const removedJobs = [...before.jobs.keys()].filter((id) => !after.jobs.has(id));
		for (const [jobId, afterJob] of after.jobs) {
			const beforeJob = before.jobs.get(jobId);
			const afterJobIf = normalizeExpr(afterJob.if);
			const beforeJobIf = normalizeExpr(beforeJob?.if ?? null);

			const jobNeedsGuard =
				afterJobIf &&
				EVENT_REF.test(afterJobIf) &&
				afterJobIf !== beforeJobIf &&
				(beforeJob !== undefined || removedJobs.length > 0) &&
				!isEventWideningOrSame(beforeJob ? beforeJobIf : null, afterJobIf, after.events);

			if (jobNeedsGuard) {
				const covered = newlyAdded.some(({ entry }) =>
					coversJobNarrowing(entry, file, afterJob, null, [
						'moved-to-daily',
						'trigger-narrowed',
						'retired',
					])
				);
				if (!covered) {
					problems.push(
						`${WORKFLOWS_DIR}/${file}: job "${jobId}" added or narrowed event condition (${afterJobIf}) with no gate decision entry; record one with \`node scripts/gate-decisions.mjs add moved-to-daily --workflow ${file} --job ${jobId} ...\``
					);
				}
			}

			// Step-level event conditions on existing jobs (including renamed steps).
			const beforeKeys = stepKeys(beforeJob?.steps ?? []);
			const beforeStepsByKey = new Map((beforeJob?.steps ?? []).map((s, i) => [beforeKeys[i], s]));
			const afterKeys = stepKeys(afterJob.steps);
			const afterStepKeys = new Set(afterKeys);
			const removedSteps = [...beforeStepsByKey.keys()].filter((k) => !afterStepKeys.has(k));

			for (const [i, step] of afterJob.steps.entries()) {
				const afterStepIf = normalizeExpr(step.if);
				if (!afterStepIf || !EVENT_REF.test(afterStepIf)) continue;
				const prevStep = beforeStepsByKey.get(afterKeys[i]);
				const beforeStepIf = normalizeExpr(prevStep?.if ?? null);
				if (afterStepIf === beforeStepIf) continue;
				const stepNeedsGuard =
					(prevStep !== undefined ||
						removedSteps.length > 0 ||
						(beforeJob === undefined && removedJobs.length > 0)) &&
					!isEventWideningOrSame(prevStep ? beforeStepIf : null, afterStepIf, after.events);
				if (stepNeedsGuard) {
					const covered = newlyAdded.some(({ entry }) =>
						coversJobNarrowing(entry, file, afterJob, step, [
							'moved-to-daily',
							'trigger-narrowed',
							'retired',
						])
					);
					if (!covered) {
						problems.push(
							`${WORKFLOWS_DIR}/${file}: job "${jobId}" step "${step.label}" added or narrowed event condition (${afterStepIf}) with no gate decision entry; record one with \`node scripts/gate-decisions.mjs add moved-to-daily --workflow ${file} --job ${jobId} ...\``
						);
					}
				}
			}
		}
	}

	return problems;
}
