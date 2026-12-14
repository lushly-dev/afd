#!/usr/bin/env node
/**
 * What an epic cost, by language, and the parity gap count (#3133, decision S4 of the
 * implementation-strategy record).
 *
 * Counts the way `docs/features/complete/implementation-strategy/proposal.md` does, so a closed
 * epic's figures compare with the three features measured there:
 *
 * - Each pull request is one squash commit on `main`; lines are `git show --numstat` insertions.
 * - A path's area is its prefix: `spec/`; `packages/rust/`, `packages/cpp/` and `python/`; any
 *   other `packages/` path is TypeScript, except a todo backend under
 *   `packages/examples/todo/backends/<language>/`, which counts for its language. Docs are
 *   `docs/`, `.changeset/` and `.claude/`. Everything else is Other.
 * - A test is a path with a `test` or `tests` folder or a test file name. A vector harness is a
 *   code file outside `spec/` and the docs with `vectors` in its name; its lines are counted per
 *   language and are also among that language's tests when the path is a test. A binary file
 *   counts as a file, with no lines.
 * - Elapsed time runs from the first pull request's `createdAt` to the last one's `mergedAt`.
 * - The gap count reads `docs/language-parity.md`: a cell counts when it sits in a table under
 *   `## Capability matrix`, is not in the first column, and begins with the whole word `Planned`,
 *   `Partial` or `No`.
 *
 * Usage:
 *   node scripts/epic-cost.mjs <pr>...            the epic's pull requests (reads `gh`)
 *   node scripts/epic-cost.mjs --commit <sha>...  squash commits, without times (no ranges: a range
 *                                                 on `main` also holds other work)
 *   node scripts/epic-cost.mjs --gaps [<rev>]     the gap count alone (default HEAD)
 *   --json prints the figures as JSON instead of Markdown.
 * The Markdown goes in the epic's `STATUS.md` and a row in `docs/operations/epic-costs.md`.
 */

import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

export const AREAS = ['Spec and vectors', 'TypeScript', 'Rust', 'Python', 'C++', 'Docs', 'Other'];
const BACKENDS = { typescript: 'TypeScript', rust: 'Rust', python: 'Python', cpp: 'C++' };
const PARITY = 'docs/language-parity.md';

/** The area a changed path counts for. */
export function areaOf(path) {
	if (path.startsWith('spec/')) return 'Spec and vectors';
	const backend = path.match(/^packages\/examples\/todo\/backends\/([^/]+)\//)?.[1];
	if (backend) return BACKENDS[backend] ?? 'Other';
	if (path.startsWith('packages/rust/')) return 'Rust';
	if (path.startsWith('packages/cpp/')) return 'C++';
	if (path.startsWith('python/')) return 'Python';
	if (path.startsWith('packages/')) return 'TypeScript';
	if (/^(docs|\.changeset|\.claude)\//.test(path)) return 'Docs';
	return 'Other';
}

/** Whether a path is a test: a `test` or `tests` folder, or a test file name. */
export function isTest(path) {
	const parts = path.split('/');
	const name = parts.at(-1);
	return (
		parts.slice(0, -1).some((part) => part === 'test' || part === 'tests') ||
		/(^tests?[._]|_tests?\.|\.test\.|\.spec\.)/.test(name)
	);
}

/** Whether a path is code that runs shared vectors: outside `spec/`, `vectors` in its name. */
export function isHarness(path) {
	return !path.startsWith('spec/') && /vectors/.test(path.split('/').at(-1));
}

/** Per-area files, insertions and test insertions, from `git show --numstat` lines. */
export function tally(numstat) {
	const areas = Object.fromEntries(
		AREAS.map((area) => [area, { files: new Set(), added: 0, tests: 0, harness: 0 }])
	);
	let deleted = 0;
	for (const line of numstat) {
		const [add, del, ...rest] = line.split('\t');
		if (rest.length === 0) continue; // not a numstat line
		const path = renamed(rest.join('\t'));
		const area = areas[areaOf(path)];
		area.files.add(path);
		if (add === '-') continue; // a binary file: no lines
		area.added += Number(add);
		deleted += Number(del);
		if (isTest(path)) area.tests += Number(add);
		if (isHarness(path) && !['Spec and vectors', 'Docs'].includes(areaOf(path)))
			area.harness += Number(add);
	}
	const rows = AREAS.map((name) => ({
		area: name,
		files: areas[name].files.size,
		added: areas[name].added,
		tests: areas[name].tests,
		harness: areas[name].harness,
	}));
	const files = new Set(AREAS.flatMap((name) => [...areas[name].files])).size;
	const added = rows.reduce((sum, row) => sum + row.added, 0);
	const harness = rows.reduce((sum, row) => sum + row.harness, 0);
	return { rows, files, added, deleted, harness };
}

/** `old => new` and `dir/{old => new}/file` rename spellings, as the new path. */
function renamed(path) {
	return path
		.replace(/\{[^{}]* => ([^{}]*)\}/g, '$1')
		.replace(/^.* => /, '')
		.replace(/\/\//g, '/');
}

/** Planned, Partial and No cells under `## Capability matrix`, by the record's rule. */
export function countGaps(markdown) {
	const counts = { Planned: 0, Partial: 0, No: 0 };
	let inMatrix = false;
	for (const line of markdown.split('\n')) {
		if (/^## /.test(line)) inMatrix = line.trim() === '## Capability matrix';
		if (!inMatrix || !line.trimStart().startsWith('|')) continue;
		const cells = line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').slice(1);
		for (const cell of cells) {
			const word = cell.trim().match(/^\**(Planned|Partial|No)\b/)?.[1];
			if (word) counts[word] += 1;
		}
	}
	return { ...counts, total: counts.Planned + counts.Partial + counts.No };
}

/** `ms` as days, hours and minutes, the record's spelling. */
export function elapsed(ms) {
	const minutes = Math.round(ms / 60000);
	const d = Math.floor(minutes / 1440);
	const h = Math.floor((minutes % 1440) / 60);
	const m = minutes % 60;
	const part = (n, unit) => (n ? `${n} ${unit}${n === 1 ? '' : 's'}` : '');
	return (
		[part(d, 'day'), part(h, 'hour'), part(m, 'minute')].filter(Boolean).join(' ') || '0 minutes'
	);
}

const number = (n) => n.toLocaleString('en-US');

/** The figures as the record's Markdown table and lines. */
export function markdown({ tally: t, prs, span, gaps, rev }) {
	const lines = [
		'| | Files | Lines added | Of which tests | Of which vector harnesses |',
		'| --- | --- | --- | --- | --- |',
		...t.rows
			.filter((row) => row.files > 0)
			.map((row) => {
				const none = ['Spec and vectors', 'Docs'].includes(row.area);
				const tests = none ? 'n/a' : number(row.tests);
				const harness = none ? 'n/a' : number(row.harness);
				return `| ${row.area} | ${row.files} | ${number(row.added)} | ${tests} | ${harness} |`;
			}),
		`| **Total** | **${t.files}** | **${number(t.added)}** (${number(t.deleted)} deleted) | | **${number(t.harness)}** |`,
		'',
		`- Pull requests: ${prs.map((pr) => (pr.number ? `#${pr.number} (\`${pr.oid.slice(0, 9)}\`)` : `\`${pr.oid.slice(0, 9)}\``)).join(', ')}.`,
		`- Vector harnesses (files outside \`spec/\` with \`vectors\` in the name, most of them also counted as tests): ${number(t.harness)} lines, ${t.added ? Math.round((100 * t.harness) / t.added) : 0}% of the total.`,
	];
	if (span)
		lines.push(
			`- Elapsed: the first pull request opened at ${span.from} and the last merged at ${span.to}, which is ${elapsed(Date.parse(span.to) - Date.parse(span.from))}.`
		);
	lines.push(
		`- Parity gaps at \`${rev.slice(0, 9)}\` (\`${PARITY}\`): ${gaps.total} (Planned ${gaps.Planned}, Partial ${gaps.Partial}, No ${gaps.No}).`,
		'',
		'Row for docs/operations/epic-costs.md (name the epic):',
		'',
		ledgerRow({ tally: t, prs, span, gaps })
	);
	return lines.join('\n');
}

const LANGUAGES = ['TypeScript', 'Rust', 'Python', 'C++'];

/** One row of the epic cost ledger, with `<epic>` for the epic's name and issue. */
export function ledgerRow({ tally: t, prs, span, gaps }) {
	const of = (area) => t.rows.find((row) => row.area === area);
	const languageLines = LANGUAGES.reduce((sum, area) => sum + of(area).added, 0);
	const languageTests = LANGUAGES.reduce((sum, area) => sum + of(area).tests, 0);
	const percent = (part, whole) => `${whole ? Math.round((100 * part) / whole) : 0}%`;
	const cells = [
		'<epic>',
		prs.map((pr) => (pr.number ? `#${pr.number}` : `\`${pr.oid.slice(0, 9)}\``)).join(', '),
		span ? span.to.slice(0, 10) : '',
		number(of('Spec and vectors').added),
		...LANGUAGES.map((area) => number(of(area).added)),
		number(of('Docs').added + of('Other').added),
		number(t.added),
		percent(languageTests, languageLines),
		`${number(t.harness)} (${percent(t.harness, t.added)})`,
		span ? elapsed(Date.parse(span.to) - Date.parse(span.from)) : '',
		String(gaps.total),
	];
	return `| ${cells.join(' | ')} |`;
}

const git = (...args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 1 << 28 });

function main(argv) {
	const json = argv.includes('--json');
	const rest = argv.filter((arg) => arg !== '--json');
	if (rest[0] === '--gaps') {
		const rev = git('rev-parse', rest[1] ?? 'HEAD').trim();
		const gaps = countGaps(git('show', `${rev}:${PARITY}`));
		console.log(
			json
				? JSON.stringify({ rev, gaps })
				: `Parity gaps at ${rev.slice(0, 9)}: ${gaps.total} (Planned ${gaps.Planned}, Partial ${gaps.Partial}, No ${gaps.No})`
		);
		return 0;
	}
	const byCommit = rest[0] === '--commit';
	const ids = byCommit ? rest.slice(1) : rest;
	if (ids.length === 0 || (!byCommit && ids.some((id) => !/^\d+$/.test(id)))) {
		console.error("  ✘ Name the epic's pull requests by number, or --commit <sha>...");
		console.error('    💡 node scripts/epic-cost.mjs 2796 2846 2865 2937 2989');
		return 1;
	}
	const range = ids.find((id) => id.includes('..'));
	if (range) {
		console.error(
			`  ✘ ${range} is a range; name each squash commit, since a range on main holds other work`
		);
		console.error('    💡 node scripts/epic-cost.mjs --commit bdc08b4b3 7f994c7e4');
		return 1;
	}
	const seen = new Set();
	const prs = ids.flatMap((id) => {
		const pr = byCommit ? { oid: git('rev-parse', id).trim() } : pullRequest(id);
		if (seen.has(pr.oid)) return []; // named twice: count it once
		seen.add(pr.oid);
		return [pr];
	});
	const merge = prs.find(
		(pr) => git('rev-list', '--parents', '-n', '1', pr.oid).trim().split(' ').length > 2
	);
	if (merge) {
		console.error(
			`  ✘ ${merge.oid.slice(0, 9)} is a merge commit, which --numstat counts as no lines`
		);
		console.error('    💡 Name the squash commit each pull request landed as on main');
		return 1;
	}
	const numstat = prs.flatMap((pr) =>
		git('show', '--numstat', '--format=', pr.oid).split('\n').filter(Boolean)
	);
	const t = tally(numstat);
	const span = byCommit
		? null
		: {
				from: prs.map((pr) => pr.createdAt).sort()[0],
				to: prs
					.map((pr) => pr.mergedAt)
					.sort()
					.at(-1),
			};
	const last = byCommit ? prs.at(-1).oid : prs.find((pr) => pr.mergedAt === span.to).oid;
	const gaps = countGaps(git('show', `${last}:${PARITY}`));
	console.log(
		json
			? JSON.stringify({ prs, tally: t, span, gaps, rev: last }, null, '\t')
			: markdown({ tally: t, prs, span, gaps, rev: last })
	);
	return 0;
}

/** A merged pull request's squash commit and times, from `gh`. */
function pullRequest(id) {
	const pr = JSON.parse(
		execFileSync(
			'gh',
			['pr', 'view', id, '--json', 'number,state,createdAt,mergedAt,mergeCommit'],
			{
				encoding: 'utf8',
			}
		)
	);
	if (pr.state !== 'MERGED' || !pr.mergeCommit?.oid)
		throw new Error(
			`#${id} is ${pr.state.toLowerCase()}, not merged; count only merged pull requests`
		);
	return {
		number: pr.number,
		oid: pr.mergeCommit.oid,
		createdAt: pr.createdAt,
		mergedAt: pr.mergedAt,
	};
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
	try {
		process.exitCode = main(process.argv.slice(2));
	} catch (error) {
		console.error(`  ✘ ${error.message.split('\n')[0]}`);
		process.exitCode = 1;
	}
}
