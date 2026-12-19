#!/usr/bin/env node
/**
 * Loam's exit check: `node scripts/loam-exit-check.mjs <loam run id> <ci run id> [--phase 2|3|4 | --phase 5
 * --milestone c | --phase 6 --milestone m1]`, `node scripts/loam-exit-check.mjs <loam run id> <ci run id>
 * <loam-desktop run id> [--phase 5 --milestone a | --phase 6 | --phase 7 | --phase 8]`, or `node scripts/loam-exit-check.mjs <loam run id>
 * <ci run id> <loam-desktop run id> <loam-plugins run id> --phase 5 [--milestone b]`. Phase 2's, by default, as
 * below; `--phase 3` is phase 3's local and hosted parts, after this comment's list.
 *
 * Step 14 of the phase 2 specification (endpoints/loam/docs/phases/2-scope-projects/spec.md, section 16)
 * runs `loam.yml` and `ci.yml` by `workflow_dispatch` on `main`, which opens every gate, and then this. It
 * fails, naming what is wrong, unless:
 *
 * 1. both runs are of lushly-dev/afd, of `.github/workflows/loam.yml` and `ci.yml`, manual, on `main`, of
 *    one commit, on their first attempt (`--allow-rerun` accepts a re-run), and a success; and by
 *    `gh run view <id> --json jobs`, each holds exactly the jobs its workflow has, every one `success`;
 * 2. by `gh run view <loam id> --log`, each exit row's `P2-E<n>:` or `P2-D<n>:` title passes in the log of
 *    each job and step its row names, read from the test reporters' result lines and not assumed from the
 *    job's success, at least as often as loam-exit-check.minimums.json records;
 * 3. no such title anywhere in that log is marked skipped, todo, failed, retried, an expected failure, or
 *    with a mark the check does not know.
 *
 * It prints a short report for STATUS.md's exit line: the repository, each run's attempt, URL and jobs, and
 * each row's passing titles counted where its row names. `ci.yml`'s log cannot show a title, since lefthook
 * prints only a summary, so its jobs prove the whole workspace by their conclusions alone, and `loam.yml`'s
 * "AFD's lean path" step shows E2's and E11's AFD side. Vitest's `it.fails` and `retry` print as a plain
 * pass, so scripts/repository-contract.test.mjs refuses them, and skips, in the tests these rows read.
 *
 * The minimums hold each count of a manual run, so an `exclude`, a skipped suite or a deleted file cannot
 * pass unnoticed. When exit tests are added or removed on purpose, run the check on a run that has them with
 * `--print-minimums` and copy the counts it prints into the file, in the same pull request.
 *
 * `--phase 3` is step 9 of the phase 3 specification (endpoints/loam/docs/phases/3-identity/spec.md, section
 * 19), P3-E16's local part. It checks the same two runs by condition 1, then each `P3-E<n>:` row of section
 * 18 in the places its row names, against loam-exit-check.p3.minimums.json, with condition 3 over `P3-`
 * titles; "Identity path" is the `loam` job's "AFD's identity path" step. P3-E12 reuses phase 2's rows and
 * minimums, as its row says: every `P2-E<n>:` and `P2-D<n>:` row above, in its own places, at
 * loam-exit-check.minimums.json's counts, with condition 3 over `P2-` titles. Budgets started under D115 (owner,
 * 2026-11-13): a ceiling rises with its measurement, so neither P3-E10 nor E12's P2-E2 hard-codes a ceiling
 * figure here; each row the specification names must be printed, at or under its own ceiling, and no row OVER.
 * D161 ends D115 on 2026-11-30 (UTC): from 2026-12-01 onward, `budget`'s `ceiling-raises` check enforces that
 * any ceiling raise carries an approved amendment in `web/scripts/ceiling-amendments.mjs`, while this exit
 * reader keeps verifying the run's printed rows against their ceilings.
 * The hosted part is step 10's: P3-H1 to P3-H5, and P3-E8's two cases left to the server (section 18's "Hosted" for
 * E8), each in the "Hosted" place, the `Hosted development profile` job's criterion step. They are phase 3's own
 * rows (`ownRows`), read when phase 3 is checked as itself: `--phase 3` is the exit, both parts, and phase 4's P4-E14,
 * which reuses "phase 3's local rows", reads the local ones alone.
 *
 * `--phase 4` is step 11 of the phase 4 specification (endpoints/loam/docs/phases/4-settings/spec.md, section
 * 20), its whole exit, which is local (D126). It checks the same two runs by condition 1, then each `P4-E<n>:`
 * row of section 19 in the places its row names, against loam-exit-check.p4.minimums.json, with condition 3
 * over `P4-` titles. E11 is withdrawn (menus are deferred, section 9) and has no count. P4-E14 reuses phase 3's
 * rows and minimums, and through P3-E12 phase 2's, each with condition 3 over its own prefix. E12's budget is
 * section 14's rows under D115, as above: each printed, at or under its own ceiling, and none OVER.
 *
 * `--phase 6 --milestone m1` is step 7 of the phase 6 specification (endpoints/loam/docs/phases/6-hosts/
 * spec.md, sections 5.3, 19 and 20), the table's `'6-m1'` entry: M1 is reached when P6-E1 to P6-E5, P6-E7 to
 * P6-E9 and P6-H1 to P6-H8 pass in their places. It checks the same two runs by condition 1 (the desktop
 * workflow is read only under `--phase 6` without `--milestone`, which is the exit's, step 13), then each of
 * those rows in the places section 19 names, against loam-exit-check.p6.minimums.json's `m1`, with condition 3
 * over every `P6-` title in the log, M1's or not. Since D162 the `Hosted development profile` job runs the
 * frozen lane: "Units" is the `loam` job's unit step for every package but `loam-host` and that job's
 * "The hosted server's unit suites with coverage" for `loam-host`, each counted on its own; "Host path" is its
 * "AFD's host path" step and "Hosted" its criterion step. P6-E9's budget is read under D115, as phase
 * 3's is. No earlier phase's row is read: M1 lists only its own (5.3), and the exit's reuse is step 13's.
 *
 * `--phase 6` without `--milestone` is step 13 of the phase 6 specification (sections 14, 19 and 20), the whole
 * exit across three runs (`loam.yml`, `ci.yml`, `loam-desktop.yml`) on one commit: every M1 row plus `P6-E6`,
 * `P6-H9` to `P6-H11`, `P6-M1`, `P6-I1`, `P6-D1` to `P6-D8`, and `P6-X1` in their places, all section 14 browser
 * budget rows (`late`, `late-hosted`, `apps`, `inbound`, `desktop-store`, `desktop-move`, and first paint), and
 * `P6-E8` reusing phase 3's full rows (local and hosted, and through `P3-E12` phase 2's and phases 0–1's rows),
 * failing closed while `placeholder` lists `"m1"` or `"exit"`.
 *
 * `--phase 5 --milestone a` is step 8 of the phase 5 specification (endpoints/loam/docs/phases/5-copilot/
 * spec.md, sections 1, 16 and 18), the table's `'5-a'` entry: milestone A, the desktop copilot, is reached when
 * P5-A1 to P5-A9 pass in their places. It takes a third id, a manual run of `loam-desktop.yml`, and holds all
 * three runs to condition 1, on one commit. Each row is counted in the places section 18's Place column names,
 * each in its own run's log: "Kernel units" is the `loam` job's unit step, the kernel package's titles alone;
 * "Chromium" its Chromium step; "Desktop on Linux" (WebKitGTK) and "Desktop on Windows" (WebView2) the
 * desktop workflow's two jobs of those names, each its "Desktop suite under tauri-driver" step. A desktop step
 * that printed no Vitest result line fails by itself, naming the step. Condition 3 reads every `P5-` title in
 * both logs, a row's place or not. Section 16's `budget` rows, and first paint's, are read under D115, as
 * phase 6's are, though no row's place names the budget. loam-exit-check.p5.minimums.json's `a` holds the
 * counts, and while the file says `placeholder` the check fails: step 8 sets them from its manual runs.
 *
 * `--phase 5 --milestone b` is milestone B of the phase 5 specification (endpoints/loam/docs/phases/5-copilot/
 * spec.md, sections 9, 16 and 18), the table's `'5-b'` entry: milestone B is reached when P5-B1 to P5-B10 pass
 * in their places (`P5-B-opt` is excluded per D149). It takes a fourth id, a manual run of `loam-plugins.yml`
 * (for P5-B9's Health native app), and holds all four runs to condition 1, on one commit. Condition 3 reads every
 * `P5-` title in the loam, desktop and plugins logs, a row's place or not. Section 16's `budget` rows are read
 * under D115, as in milestone A. loam-exit-check.p5.minimums.json's `b` holds its counts, failing closed while
 * `placeholder` lists `"b"`.
 *
 * `--phase 5 --milestone c` is milestone C (sections 10, 16 and 18, `'5-c'`): P5-C1 to P5-C6 and the hosted
 * copilot end-to-end row P6-X1, over the loam and ci runs alone (2 ids), failing closed while `placeholder` lists
 * `"c"`. `--phase 5` without `--milestone` is phase 5's whole exit (step 18): milestones A, B and C together over
 * all four runs, failing closed if any of `a`, `b` or `c` is still a placeholder.
 *
 * `--phase 7` is step 18 of the phase 7 specification (endpoints/loam/docs/phases/7-builder/spec.md, sections 14, 19
 * and 20), the whole exit across three runs (`loam.yml`, `ci.yml`, `loam-desktop.yml`) on one commit: P7-A1 to P7-A9,
 * P7-B1 to P7-B4 and P7-C1 to P7-C3, each in the places section 19 names (the table's `7` entry): "Units" both halves
 * (and P7-A5's uninstrumented timing step), "Browsers" Chromium, and Firefox and WebKit where the row runs there,
 * "Desktop" the desktop workflow's Linux, Windows and macOS jobs, and "Hosted" the hosted criterion. Condition 3 reads
 * every `P7-` title in the loam and desktop logs. Section 14's bundle rows are read under D115, as phase 5's section 16
 * is, though no row's place names them. loam-exit-check.p7.minimums.json holds the counts by milestone (`a`, `b`, `c`).
 *
 * `--phase 8` is step 6 of the phase 8 specification (endpoints/loam/docs/phases/8-guides/spec.md, sections 6.1 and 7),
 * the whole exit across three runs (`loam.yml`, `ci.yml`, `loam-desktop.yml`) on one commit: P8-G1 to P8-G4, P8-S1 to
 * P8-S3 and P8-C1 to P8-C2, each in the places section 6.1 names: "Units" both halves, "Chromium", "Hosted" the hosted
 * criterion, and "Desktop" the desktop workflow's Linux and Windows jobs. Condition 3 reads every `P8-` title in the loam
 * and desktop logs. Section 7's bundle rows (phase 7's, `inbound` and `inbound-skills`) are read under D115.
 * loam-exit-check.p8.minimums.json holds the counts, one object for the whole exit.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
	BUDGET_ROWS,
	LOCATIONS,
	MINIMUMS_FILE,
	P3_BUDGET_ROWS,
	P3_HOSTED_ROWS,
	P3_MINIMUMS_FILE,
	P3_ROWS,
	P4_BUDGET_ROWS,
	P4_MINIMUMS_FILE,
	P4_ROWS,
	P5_A_ROWS,
	P5_B_ROWS,
	P5_BUDGET_ROWS,
	P5_C_ROWS,
	P5_MINIMUMS_FILE,
	P6_BUDGET_ROWS,
	P6_EXIT_BUDGET_ROWS,
	P6_EXIT_ROWS,
	P6_M1_ROWS,
	P6_MINIMUMS_FILE,
	P7_BUDGET_ROWS,
	P7_MINIMUMS_FILE,
	P7_ROWS,
	P8_BUDGET_ROWS,
	P8_MINIMUMS_FILE,
	P8_ROWS,
	PHASE_MILESTONES,
	PHASES,
	REPOSITORY,
	ROWS,
	WORKFLOWS,
} from './loam-exit-check-config.mjs';

export {
	BUDGET_ROWS,
	LOCATIONS,
	MINIMUMS_FILE,
	P3_BUDGET_ROWS,
	P3_HOSTED_ROWS,
	P3_MINIMUMS_FILE,
	P3_ROWS,
	P4_BUDGET_ROWS,
	P4_MINIMUMS_FILE,
	P4_ROWS,
	P5_A_ROWS,
	P5_B_ROWS,
	P5_BUDGET_ROWS,
	P5_C_ROWS,
	P5_MINIMUMS_FILE,
	P6_BUDGET_ROWS,
	P6_EXIT_BUDGET_ROWS,
	P6_EXIT_ROWS,
	P6_M1_ROWS,
	P6_MINIMUMS_FILE,
	P7_BUDGET_ROWS,
	P7_MINIMUMS_FILE,
	P7_ROWS,
	P8_BUDGET_ROWS,
	P8_MINIMUMS_FILE,
	P8_ROWS,
	PHASE_MILESTONES,
	PHASES,
	REPOSITORY,
	ROWS,
	WORKFLOWS,
};

/**
 * ANSI escapes, as the escape character or in caret notation (`^[[32m`), which `gh run view --log` prints
 * in place of it since November 2026: neither is ever part of a title.
 */
// biome-ignore lint/suspicious/noControlCharactersInRegex: ANSI escapes are what this strips.
const ANSI = /(?:\u001b|\^\[)\[[0-9;?]*[A-Za-z]/g;
const TIMESTAMP = /^\uFEFF?\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z ?/;
/**
 * A Vitest verbose result: pnpm's prefix in a recursive run, a mark, a browser project's name in browser
 * mode, then `<path>.test.<ext> > ` and the title's segments. Console output never has this shape.
 */
const VITEST_RESULT =
	/^(?:[\w./@-]+ [\w-]+(?::[\w-]+)*: )?\s*([^\w\s])\s+(?:\|[\w-]+\|\s+|[\w-]+\s+)?[\w./@-]+\.test\.[cm]?[jt]sx? > (.*)$/u;
/** A node spec result, in the lean-path step only: a mark, the title, its duration, and any directive. */
const NODE_RESULT = /^\s*([^\w\s])\s+(.*?) \(\d+(?:\.\d+)?ms\)(?: # (.+))?$/u;
/**
 * A row title starts a title segment: `P2-E2: `, or several, as `P2-E2: P2-D9: `; phase 3's `P3-E8: `. Phase 5's
 * may carry a note before its colon, `P5-A2 (D153): `.
 */
const ROW_TITLES = {
	P2: /^(?:P2-[ED]\d+: )+/,
	// The local rows' and step 10's hosted ones (`P3-H1: `).
	P3: /^(?:P3-[EH]\d+: )+/,
	P4: /^(?:P4-E\d+: )+/,
	// Every kind of phase 6's section 19, so condition 3 reads a title of a row M1 does not list too.
	P6: /^(?:P6-[EHMIDX]\d+: )+/,
	// Every milestone's (plus step 9's `P5-S9-<n>`), so condition 3 reads any phase 5 title (while leaving `P5-B-opt` excluded per D149).
	// A note names the case a title proves, as the tests write it (`P5-A2 (D153): `, `(S1)` to `(S3)`): nothing else.
	P5: /^(?:P5-(?:[ABC]\d+|S9-\d+)(?: \([DST]\d+\))?: )+/,
	// Section 19's rows, milestones A to C. A note names what a title proves, as the tests write it: a decision or
	// threats (`(D219)`, `(T5, T10, T12)`), a section (`(3.7)`, `(section 8)`), or a review's finding (`review 10`).
	P7: /^(?:P7-[ABC]\d+(?: \((?:[DT]\d+(?:, [DT]\d+)*|\d+(?:\.\d+)?|section \d+)\)| review(?: \d+)?)?: )+/,
	// Section 6.1's rows. A segment may name several, as the tests write them: `P8-S2 / P8-S3: `, `P8-G4 & P8-G3: `.
	P8: /^(?:P8-[GSC]\d+(?: [/&] P8-[GSC]\d+)*: )+/,
};
/**
 * A segment that starts with a row's ID in any form, for condition 3 alone: a result that is no plain pass is a
 * finding even when a note the strict form does not take (`P7-A6 (section 3.7): `) keeps it from any count. Phases 7
 * and 8 only, so the earlier exits read as they were recorded (phase 5's `P5-B-opt` stays excluded, D149).
 */
const LOOSE_ROW_TITLES = { P7: /^P7-[ABC]\d+(?!\d)/, P8: /^P8-[GSC]\d+(?!\d)/ };
const VITEST_STATUS = { '✓': 'pass', '×': 'fail', '↓': 'skip', '□': 'todo' };
const NODE_STATUS = { '✔': 'pass', '✖': 'fail', '﹣': 'skip' };
const RETRIED = /\(retry x\d+\)/;

/**
 * The rows a test claims: those its own title starts with, else those of its nearest describe that starts
 * with any. A describe that groups a scenario's tests does not claim a row for a test that names its own.
 */
function claimedRows(segments, rowTitle) {
	for (let index = segments.length - 1; index >= 0; index -= 1) {
		const prefix = rowTitle.exec(segments[index]);
		if (prefix)
			return [
				...new Set(prefix[0].replace(/ \([^)]*\)/g, '').match(/P\d-(?:S9-\d+|[A-Z]+\d+)/g) ?? []),
			].map((id) => id.slice(3));
	}
	return [];
}

/**
 * Reads `gh run view --log`: each line is `<job>\t<step>\t<timestamp> <text>`. Returns each test result
 * whose title claims a row, with its job, step, status and rows. Only a result line counts: Vitest's verbose
 * shape anywhere, node's spec shape in the lean-path step. A status is `pass` only for a passing mark with
 * no retry and no node directive (`# SKIP`, `# TODO`, `# EXPECTED FAILURE`); an unknown mark is its own
 * status, so a change of format fails closed. `prefix` is the phase whose titles it reads, `P2` to `P8`;
 * each is read alone, so an earlier phase's reading is the same with a later phase's titles in the log.
 */
export function readTitles(log, prefix = 'P2') {
	const rowTitle = ROW_TITLES[prefix];
	const titles = [];
	for (const raw of log.split('\n')) {
		const [job, step, ...rest] = raw.split('\t');
		if (rest.length === 0) continue;
		const text = rest.join('\t').replace(ANSI, '').replace(TIMESTAMP, '').trimEnd();
		let mark;
		let segments;
		let status;
		const vitest = VITEST_RESULT.exec(text);
		const node = vitest || step !== LOCATIONS.lean.step ? null : NODE_RESULT.exec(text);
		if (vitest) {
			[, mark] = vitest;
			segments = vitest[2].split(' > ');
			status = VITEST_STATUS[mark] ?? `unknown mark "${mark}"`;
		} else if (node) {
			[, mark] = node;
			segments = [node[2]];
			status = node[3]
				? node[3].trim().toLowerCase()
				: (NODE_STATUS[mark] ?? `unknown mark "${mark}"`);
		} else continue;
		if (status === 'pass' && RETRIED.test(text)) status = 'retried';
		const rows = claimedRows(segments, rowTitle);
		if (rows.length > 0) titles.push({ job, step, status, rows, text: text.trim() });
		else if (status !== 'pass' && LOOSE_ROW_TITLES[prefix]) {
			// No pass, so no count: its rows are named only for condition 3's message.
			const loose = segments
				.map((segment) => LOOSE_ROW_TITLES[prefix].exec(segment)?.[0])
				.filter(Boolean);
			if (loose.length > 0)
				titles.push({ job, step, status, rows: [loose.at(-1).slice(3)], text: text.trim() });
		}
	}
	return titles;
}

/** A place's job and step, and the other shards it runs in (`also`, #902): where a run of today's workflow has it. */
function shardsOf(location) {
	return [{ job: location.job, step: location.step }, ...(location.also ?? [])];
}

/** Every step a place is read in: its shards, and where a run from before they were split had it (`before`). */
function partsOf(location) {
	return [...shardsOf(location), ...(location.before ? [location.before] : [])];
}

/** The text a place's steps printed, without the log's prefix or colour. */
function stepText(log, location) {
	const parts = partsOf(location);
	const lines = [];
	for (const raw of log.split('\n')) {
		const [job, step, ...rest] = raw.split('\t');
		if (rest.length > 0 && parts.some((part) => job === part.job && step === part.step))
			lines.push(rest.join('\t').replace(ANSI, '').replace(TIMESTAMP, ''));
	}
	return lines;
}

/** E2's bundle budget, read from the budget script's rows: each ceiling as specified, and within it. */
export function readBudget(log, location = LOCATIONS.budget) {
	const lines = stepText(log, location);
	const problems = [];
	const found = [];
	for (const { label, ceiling } of BUDGET_ROWS) {
		const pattern = new RegExp(`^${label}\\s+([\\d,]+)\\s+of\\s+([\\d,]+)\\s+(OVER|\\d+%)`);
		const row = lines.map((line) => pattern.exec(line.trim())).find(Boolean);
		if (!row) {
			problems.push(`${location.label}: no "${label}" row in the step's log`);
			continue;
		}
		const [bytes, printed] = [row[1], row[2]].map((value) => Number(value.replaceAll(',', '')));
		if (printed !== ceiling)
			problems.push(`${location.label}: "${label}" is held to ${printed}, not ${ceiling}`);
		if (row[3] === 'OVER' || bytes > ceiling)
			problems.push(`${location.label}: "${label}" is ${bytes}, over ${ceiling}`);
		found.push(`${label} ${bytes} of ${ceiling}`);
	}
	if (lines.some((line) => /budget: over the ceiling/.test(line)))
		problems.push(`${location.label}: the step reports a row over its ceiling`);
	return { problems, found };
}

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// Each figure a number, its thousands grouped: a comma alone, or a stray one, is no measurement.
const BUDGET_ROW = /\s(\d{1,3}(?:,\d{3})*)\s+of\s+(\d{1,3}(?:,\d{3})*)\s+(OVER|\d+%)$/;

/**
 * The budget under D115, for phase 3: each label named is printed once, at or under the ceiling it is held
 * to, and no row of the step is OVER or reported over. `labels` are the starts of the rows' labels.
 */
export function readBudgetWithin(log, labels, location = LOCATIONS.budget) {
	const lines = stepText(log, location).map((line) => line.trim());
	const problems = [];
	const found = [];
	const rows = lines.filter((line) => BUDGET_ROW.test(line));
	if (rows.length === 0) problems.push(`${location.label}: no budget row in the step's log`);
	for (const line of rows) {
		const [, bytes, ceiling, mark] = BUDGET_ROW.exec(line);
		const [used, held] = [bytes, ceiling].map((value) => Number(value.replaceAll(',', '')));
		if (mark === 'OVER' || used > held)
			problems.push(
				`${location.label}: "${line.slice(0, line.length - BUDGET_ROW.exec(line)[0].length).trim()}" is ${used}, over ${held}`
			);
	}
	for (const label of labels) {
		const matches = rows.filter((line) => new RegExp(`^${escapeRegExp(label)}\\b`).test(line));
		if (matches.length !== 1) {
			problems.push(
				`${location.label}: ${matches.length === 0 ? 'no' : matches.length} "${label}" row${matches.length === 0 ? '' : 's'} in the step's log`
			);
			continue;
		}
		const [, bytes, ceiling] = BUDGET_ROW.exec(matches[0]);
		found.push(`${label} ${bytes.replaceAll(',', '')} of ${ceiling.replaceAll(',', '')}`);
	}
	if (lines.some((line) => /budget: over the ceiling/.test(line)))
		problems.push(`${location.label}: the step reports a row over its ceiling`);
	return { problems, found };
}

const TIMESTAMP_CAPTURE = /^\uFEFF?(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.\d+)?Z ?/;
const STEP_BOUNDARY = /^##\[group\](?:Run |Post )/;

/**
 * Resolves `UNKNOWN STEP` lines that `gh run view --log` emits once GitHub Actions compacts a run's log zip
 * to per-job `<n>_<job>.txt` files (without per-step files, #2181). Lines with an explicit step name are
 * never altered, and jobs without step timestamps keep `UNKNOWN STEP` so checks fail closed.
 */
export function resolveLogSteps(log, run) {
	if (!log.includes('\tUNKNOWN STEP\t') || !Array.isArray(run?.jobs)) return log;
	const stepsByJob = new Map();
	for (const job of run.jobs) {
		const timed = (job.steps ?? [])
			.filter((step) => step.conclusion !== 'skipped' && step.startedAt && step.completedAt)
			.sort((a, b) => (a.number ?? 0) - (b.number ?? 0))
			.map((step) => ({
				name: step.name,
				startSec: Date.parse(step.startedAt),
				endSec: Date.parse(step.completedAt),
			}))
			.filter((step) => Number.isFinite(step.startSec) && Number.isFinite(step.endSec));
		if (timed.length > 0) stepsByJob.set(job.name, timed);
	}
	if (stepsByJob.size === 0) return log;
	const cursors = new Map();
	return log
		.split('\n')
		.map((raw) => {
			const first = raw.indexOf('\t');
			if (first === -1) return raw;
			const second = raw.indexOf('\t', first + 1);
			if (second === -1) return raw;
			const step = raw.slice(first + 1, second);
			if (step !== 'UNKNOWN STEP') return raw;
			const job = raw.slice(0, first);
			const steps = stepsByJob.get(job);
			if (!steps) return raw;
			const body = raw.slice(second + 1);
			const stamp = TIMESTAMP_CAPTURE.exec(body);
			if (!stamp) return raw;
			const tsSec = Date.parse(`${stamp[1]}Z`);
			const text = body.slice(stamp[0].length);
			let index = cursors.get(job) ?? 0;
			let advanced = false;
			while (index + 1 < steps.length && tsSec > steps[index].endSec) {
				index += 1;
				advanced = true;
			}
			if (
				!advanced &&
				index + 1 < steps.length &&
				tsSec >= steps[index + 1].startSec &&
				STEP_BOUNDARY.test(text)
			) {
				index += 1;
			}
			cursors.set(job, index);
			const assigned = steps[index];
			if (tsSec < assigned.startSec || tsSec > assigned.endSec) return raw;
			return `${job}\t${assigned.name}\t${body}`;
		})
		.join('\n');
}

/**
 * Condition 1 for one run: this repository, the right workflow file, a manual run on main, completed and a
 * success, on its first attempt unless `allowRerun`, and every job a success.
 */
export function checkRun(run, workflow, { allowRerun = false, historicalJobs = [] } = {}) {
	const problems = [];
	const where = `${workflow.file} run ${run.databaseId}`;
	if (run.repository !== REPOSITORY)
		problems.push(`${where} is in ${run.repository}, not ${REPOSITORY}`);
	if (run.path !== `.github/workflows/${workflow.file}`)
		problems.push(`${where} ran ${run.path}, not .github/workflows/${workflow.file}`);
	if (run.workflowName !== workflow.name)
		problems.push(`${where} is a run of "${run.workflowName}", not "${workflow.name}"`);
	if (run.event !== 'workflow_dispatch')
		problems.push(
			`${where} was triggered by ${run.event}, not workflow_dispatch, so its gates were not all open`
		);
	if (run.headBranch !== 'main') problems.push(`${where} ran on ${run.headBranch}, not main`);
	if (run.status !== 'completed') problems.push(`${where} is ${run.status}, not completed`);
	else if (run.conclusion !== 'success')
		problems.push(`${where} concluded ${run.conclusion}, not success`);
	if (run.attempt !== 1 && !allowRerun)
		problems.push(
			`${where} is attempt ${run.attempt}: a re-run can hide its first attempt's failure; pass --allow-rerun to accept it`
		);
	const aliases = workflow.jobAliases ?? {};
	const skippedJobs = workflow.skippedJobs ?? [];
	const canonicalName = (name) => aliases[name] ?? name;
	const names = run.jobs.map((job) => canonicalName(job.name));
	const uniqueNames = new Set(names);
	const matchedHistorical = historicalJobs.find(
		(expected) =>
			names.length === expected.length &&
			uniqueNames.size === expected.length &&
			expected.every((name) => uniqueNames.has(name))
	);
	const expectedJobs = matchedHistorical ?? workflow.jobs;
	// Exactly once each: a job listed twice is not the list, whatever its conclusions.
	for (const name of expectedJobs)
		if (!names.includes(name)) problems.push(`${where}: job "${name}" is missing`);
	for (const name of uniqueNames)
		if (names.filter((entry) => entry === name).length > 1)
			problems.push(`${where}: job "${name}" appears more than once`);
	for (const job of run.jobs) {
		const canonical = canonicalName(job.name);
		if (skippedJobs.includes(canonical)) {
			if (job.conclusion !== 'skipped')
				problems.push(
					`${where}: pull-request-only job "${job.name}" is ${job.conclusion || job.status}, not skipped`
				);
			continue;
		}
		if (!expectedJobs.includes(canonical))
			problems.push(`${where}: job "${job.name}" is not one the check knows`);
		if (job.conclusion !== 'success')
			problems.push(`${where}: job "${job.name}" is ${job.conclusion || job.status}, not success`);
	}
	return problems;
}

/** A location's steps, each from its own run's jobs: present, and a success. A missing job is `checkRun`'s. */
function checkStep(run, location) {
	return partsOf(location).flatMap((part) => {
		const job = run.jobs.find((entry) => entry.name === part.job);
		if (!job) return [];
		const step = job.steps?.find((entry) => entry.name === part.step);
		if (!step) return [`${location.label}: job "${part.job}" has no step "${part.step}"`];
		if (step.conclusion !== 'success')
			return [`${location.label}: step "${part.step}" is ${step.conclusion}, not success`];
		return [];
	});
}

function readMinimumsFile(file) {
	// Named from this folder; an absolute name is read as it is, which is what `path.relative`
	// gives for a file on another Windows drive (#2624).
	return JSON.parse(readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), file), 'utf8'));
}
export function readMinimums(file = MINIMUMS_FILE) {
	return readMinimumsFile(file).minimums;
}
/**
 * Whether a minimums file holds placeholders, not a manual run's counts: its `placeholder` is true, or lists the
 * milestone's key, so one milestone's counts can be set while a later one's are still placeholders. Any other value
 * of the field fails safe: it is read as placeholders.
 */
export function minimumsArePlaceholders(file, key) {
	const { placeholder } = readMinimumsFile(file);
	if (placeholder === undefined || placeholder === false) return false;
	if (placeholder === true) return true;
	// Any other value is a mistake made by hand, read as placeholders, so it can never let a run pass.
	if (!Array.isArray(placeholder) || !placeholder.every((entry) => typeof entry === 'string'))
		return true;
	return Array.isArray(key)
		? key.some((entry) => placeholder.includes(entry))
		: key !== undefined && placeholder.includes(key);
}

/** Condition 3: every title of the phase's prefix that is not a plain pass, by name. */
function titleProblems(titles, prefix) {
	return titles
		.filter((title) => title.status !== 'pass')
		.map(
			(title) =>
				`${title.rows.map((row) => `${prefix}-${row}`).join(', ')} is marked ${title.status} in "${title.job}", step "${title.step}": ${title.text}`
		);
}

/** A phase's minimums as its file records them (`file`, its committed one by default): the whole file's, or its milestone's object. */
function fileMinimums(id, file = PHASES[id].minimumsFile) {
	const { minimumsKey, milestoneKeys } = PHASES[id];
	const minimums = readMinimums(file);
	if (milestoneKeys) {
		const merged = {};
		for (const [key, rows] of Object.entries(milestoneKeys)) {
			const section = minimums[key] ?? {};
			for (const { row } of rows) if (section[row] !== undefined) merged[row] = section[row];
		}
		return merged;
	}
	return minimumsKey === undefined ? minimums : (minimums[minimumsKey] ?? {});
}

/** The counts observed in the shape the phase's minimums file holds them. */
export function minimumsShape(id, observed) {
	const { minimumsKey, milestoneKeys } = PHASES[id];
	if (milestoneKeys) {
		return Object.fromEntries(
			Object.entries(milestoneKeys).map(([key, rows]) => [
				key,
				Object.fromEntries(
					rows
						.filter(({ row }) => Object.hasOwn(observed, row))
						.map(({ row }) => [row, observed[row]])
				),
			])
		);
	}
	return minimumsKey === undefined ? observed : { [minimumsKey]: observed };
}

/**
 * A phase's rows: its `rows`, then its `ownRows` when it is checked as itself (`reused` false), as phase 3's hosted
 * part is.
 */
function rowsOf(id, reused) {
	const { rows, ownRows } = PHASES[id];
	return reused || !ownRows ? rows : [...rows, ...ownRows];
}

/**
 * Whether a title ran in a place only the phase's `ownRows` name, none of its `rows`: phase 3's hosted step. Another
 * phase that reuses it reads its local rows alone, so condition 3 there leaves such a title to the phase's own check.
 */
function ranOnlyInOwnPlaces(id, title) {
	const local = new Set(PHASES[id].rows.flatMap((row) => row.in));
	return (PHASES[id].ownRows ?? []).some(({ in: places }) =>
		places.some((key) => !local.has(key) && ranIn(title, LOCATIONS[key]))
	);
}

/** Every place a phase reads, its reused phases' included: its rows', and the budget's for a `budgetLine`. */
function placesOf(id, reused = false) {
	return [
		...rowsOf(id, reused).flatMap((row) =>
			row.reuse ? placesOf(row.reuse, !row.includeOwn) : row.in
		),
		...(PHASES[id].budgetLine ? ['budget'] : []),
	];
}

/** Titles read from each run's log, each marked with the workflow it ran in (`run`, as `LOCATIONS` names it). */
function titlesOf(logs, prefix) {
	return Object.entries(logs).flatMap(([run, log]) =>
		readTitles(log, prefix).map((title) => ({ ...title, run }))
	);
}

/** Whether a title ran in a place: its run, job and step, and the place's file or package if it names one. */
function ranIn(title, location) {
	return (
		title.run === (location.workflow ?? 'loam') &&
		partsOf(location).some((part) => title.job === part.job && title.step === part.step) &&
		(!location.within || location.within.test(title.text))
	);
}

/** The Vitest result lines a place's step printed, any title's: none means the step's output was not read. */
function resultLines(log, location) {
	return stepText(log, location).filter((text) => VITEST_RESULT.test(text.trimEnd())).length;
}

/**
 * Conditions 2 and 3 over one phase's rows: each row's passing titles counted in each place it names, against
 * its minimums; a reused phase checked whole, its row problems prefixed with the row that reuses it. Returns
 * the title problems (condition 3, this phase's and each reused phase's, in that order), the row problems,
 * the report's lines and the counts observed for this phase's own rows.
 */
function checkPhase(
	id,
	{
		log,
		desktopLog,
		pluginsLog,
		minimumsOf,
		fileOf = (phase) => PHASES[phase].minimumsFile,
		reused = false,
	}
) {
	const { prefix, budgetRows, budgetLine } = PHASES[id];
	const minimumsFile = fileOf(id);
	const rows = rowsOf(id, reused);
	const line = reused ? PHASES[id].line : { ...PHASES[id].line, ...PHASES[id].ownLine };
	const logs = {
		loam: log,
		...(desktopLog === undefined ? {} : { desktop: desktopLog }),
		...(pluginsLog === undefined ? {} : { plugins: pluginsLog }),
	};
	const titles = titlesOf(logs, prefix).filter(
		(title) => !(reused && ranOnlyInOwnPlaces(id, title))
	);
	const titleIssues = titleProblems(titles, prefix);
	const titlesByPrefix = new Map([[prefix, titles]]);
	const extraRowsByPrefix = new Map();
	for (const entry of rows) {
		if (!entry.prefix || entry.prefix === prefix) continue;
		if (!extraRowsByPrefix.has(entry.prefix)) extraRowsByPrefix.set(entry.prefix, new Set());
		extraRowsByPrefix.get(entry.prefix).add(entry.row);
	}
	for (const [extraPrefix, extraRows] of extraRowsByPrefix) {
		const extraTitles = titlesOf(logs, extraPrefix).filter((title) =>
			title.rows.some((row) => extraRows.has(row))
		);
		titlesByPrefix.set(extraPrefix, extraTitles);
		titleIssues.push(...titleProblems(extraTitles, extraPrefix));
	}
	// D115: a ceiling is the one the budget script holds, so phase 2's figures are read only as itself.
	const budget = budgetRows
		? readBudgetWithin(log, budgetRows)
		: reused
			? readBudgetWithin(log, P3_BUDGET_ROWS.slice(0, 2))
			: readBudget(log);
	const minimums = minimumsOf(id);
	const problems = [];
	const nested = [];
	const report = [];
	const observed = {};
	for (const { row, prefix: rowPrefix = prefix, in: places, reuse, includeOwn } of rows) {
		if (reuse) {
			const inner = checkPhase(reuse, {
				log,
				desktopLog,
				pluginsLog,
				minimumsOf,
				fileOf,
				reused: !includeOwn,
			});
			titleIssues.push(...inner.titleIssues);
			nested.push(...inner.problems.map((problem) => `${rowPrefix}-${row}: ${problem}`));
			report.push(
				`${rowPrefix}-${row}: phase ${reuse}'s rows${includeOwn ? ' (local and hosted)' : ''}, in their places, at ${fileOf(reuse)}'s counts:`,
				...inner.report.map((entry) => `  ${entry}`)
			);
			continue;
		}
		if (places.length === 0) {
			report.push(`${rowPrefix}-${row}: ${line[row] ?? 'this check'}`);
			continue;
		}
		const rowTitles = titlesByPrefix.get(rowPrefix);
		const counts = places.map((key) => {
			const location = LOCATIONS[key];
			if (location.evidence === 'budget') {
				problems.push(...budget.problems.map((problem) => `${rowPrefix}-${row}: ${problem}`));
				return `${location.label} ${budget.found.join(', ') || 'none'}`;
			}
			const passed = rowTitles.filter(
				(title) => title.status === 'pass' && title.rows.includes(row) && ranIn(title, location)
			).length;
			observed[row] = { ...observed[row], [key]: passed };
			const floor = minimums[row]?.[key];
			if (passed === 0)
				problems.push(
					`${rowPrefix}-${row}: no passing title in ${location.label} (${shardsOf(location)
						.map((part) => `"${part.job}", step "${part.step}"`)
						.join('; or ')})`
				);
			else if (floor === undefined)
				problems.push(
					`${rowPrefix}-${row}: ${minimumsFile} records no minimum for ${location.label}`
				);
			else if (passed < floor)
				problems.push(
					`${rowPrefix}-${row}: ${passed} passing titles in ${location.label}, fewer than the ${floor} ${minimumsFile} records`
				);
			return `${location.label} ${passed}`;
		});
		report.push(`${rowPrefix}-${row}: ${counts.join('; ')}`);
	}
	if (budgetLine) {
		problems.push(...budget.problems.map((problem) => `${budgetLine}: ${problem}`));
		report.push(`${budgetLine}: ${LOCATIONS.budget.label} ${budget.found.join(', ') || 'none'}`);
	}
	return { titleIssues, problems: [...problems, ...nested], report, observed };
}

/**
 * The whole check over the runs and their logs: the Loam run's, and for a phase that reads it (`desktop`) the
 * desktop run's. Returns the problems, each naming what is wrong, the report's lines, and the counts observed
 * for the phase's own rows, in the minimums file's shape. `minimums` is the phase's own (its file by default),
 * `phase2Minimums` phase 2's when another phase reuses it, and `minimumsByPhase` any phase's, by number; each
 * defaults to the committed file, which fails the check while it says `placeholder`. `minimumsFiles` names another
 * file for a phase, by its id (`2`, `'5-a'`), read in its committed file's place, its `placeholder` included, so a test can check
 * that a file holding placeholders fails the check (#2658).
 */
export function checkExit({
	loam,
	ci,
	desktop,
	plugins,
	log,
	desktopLog,
	pluginsLog,
	phase = 2,
	minimums,
	phase2Minimums,
	minimumsByPhase = {},
	minimumsFiles = {},
	allowRerun = false,
}) {
	// A phase this check has no rows for is refused, never read as phase 2's.
	if (!Object.hasOwn(PHASES, phase)) {
		const milestones = PHASE_MILESTONES[String(phase)];
		throw new Error(
			`The exit check has no rows for phase ${phase}${milestones ? `; phase ${phase} takes --milestone ${milestones.join('|')}` : ''}`
		);
	}
	const readsDesktop = PHASES[phase].desktop === true;
	const readsPlugins = PHASES[phase].plugins === true;
	const given = { ...minimumsByPhase };
	if (phase2Minimums !== undefined) given[2] = phase2Minimums;
	if (minimums !== undefined) given[phase] = minimums;
	const fileOf = (id) => minimumsFiles[id] ?? PHASES[id].minimumsFile;
	const minimumsOf = (id) => given[id] ?? fileMinimums(id, fileOf(id));
	const resolvedLog = resolveLogSteps(log, loam);
	const problems = [
		...checkRun(loam, WORKFLOWS.loam, {
			allowRerun,
			// A run from before #875's long walk is accepted as historical (phase 7's exit postdates #902's shards
			// and predates #875); a run from before #902's shards is accepted unless `shardsOnly`, and phase 2's
			// older list for its own.
			historicalJobs: [
				WORKFLOWS.loam.beforeLongWalkJobs,
				...(PHASES[phase].shardsOnly ? [] : [WORKFLOWS.loam.beforeShardsJobs]),
				...(phase === 2 ? [WORKFLOWS.loam.phase2HistoricalJobs] : []),
			],
		}),
		...checkRun(ci, WORKFLOWS.ci, { allowRerun }),
	];
	const withDesktop = readsDesktop && desktop !== undefined && desktopLog !== undefined;
	const withPlugins = readsPlugins && plugins !== undefined && pluginsLog !== undefined;
	if (readsDesktop && !withDesktop)
		problems.push(
			`phase ${phase} reads ${readsPlugins ? 'four' : 'three'} runs: no ${WORKFLOWS.desktop.file} run and log were given, the third id`
		);
	if (readsPlugins && !withPlugins)
		problems.push(
			`phase ${phase} reads four runs: no ${WORKFLOWS.plugins.file} run and log were given, the fourth id`
		);
	if (withDesktop) problems.push(...checkRun(desktop, WORKFLOWS.desktop, { allowRerun }));
	if (withPlugins) problems.push(...checkRun(plugins, WORKFLOWS.plugins, { allowRerun }));
	if (loam.headSha !== ci.headSha)
		problems.push(
			`the runs are of different commits: loam.yml ${loam.headSha}, ci.yml ${ci.headSha}`
		);
	if (withDesktop && desktop.headSha !== loam.headSha)
		problems.push(
			`the runs are of different commits: loam.yml ${loam.headSha}, ${WORKFLOWS.desktop.file} ${desktop.headSha}`
		);
	if (withPlugins && plugins.headSha !== loam.headSha)
		problems.push(
			`the runs are of different commits: loam.yml ${loam.headSha}, ${WORKFLOWS.plugins.file} ${plugins.headSha}`
		);
	// Each phase read from its minimums file (its committed one unless `minimumsFiles` names another), a reused one
	// included: one holding placeholders fails.
	const phasesRead = (id) => [
		id,
		...PHASES[id].rows.flatMap((row) => (row.reuse ? phasesRead(row.reuse) : [])),
	];
	for (const id of new Set(phasesRead(phase))) {
		const placeholderKeys = PHASES[id].milestoneKeys
			? Object.keys(PHASES[id].milestoneKeys)
			: PHASES[id].minimumsKey;
		if (given[id] === undefined && minimumsArePlaceholders(fileOf(id), placeholderKeys))
			problems.push(
				`${fileOf(id)} holds placeholder counts, not a manual run's: set them from the runs' --print-minimums`
			);
	}

	const resolvedDesktopLog = withDesktop ? resolveLogSteps(desktopLog, desktop) : undefined;
	const resolvedPluginsLog = withPlugins ? resolveLogSteps(pluginsLog, plugins) : undefined;
	const runsByWorkflow = {
		loam: { run: loam, log: resolvedLog, workflow: WORKFLOWS.loam },
		...(withDesktop
			? { desktop: { run: desktop, log: resolvedDesktopLog, workflow: WORKFLOWS.desktop } }
			: {}),
		...(withPlugins
			? { plugins: { run: plugins, log: resolvedPluginsLog, workflow: WORKFLOWS.plugins } }
			: {}),
	};
	for (const key of new Set(placesOf(phase))) {
		const location = LOCATIONS[key];
		const entry = runsByWorkflow[location.workflow ?? 'loam'];
		if (!entry) continue;
		const stepProblems = checkStep(entry.run, location);
		problems.push(...stepProblems);
		// A step that ran, passed and printed nothing the check reads: said once per step, naming why, before its
		// rows' counts. A missing job is condition 1's, and a missing or failed step `checkStep`'s.
		// Only a Vitest step says why it would be silent; a location of another kind is read as its rows say.
		if (!location.silent || stepProblems.length > 0) continue;
		for (const part of partsOf(location)) {
			const ran = entry.run.jobs.some((job) => job.name === part.job);
			if (ran && resultLines(entry.log, part) === 0)
				problems.push(
					`${location.label}: step "${part.step}" of ${entry.workflow.file}'s "${part.job}" printed no Vitest result line; ${location.silent}`
				);
		}
	}

	const own = checkPhase(phase, {
		log: resolvedLog,
		desktopLog: resolvedDesktopLog,
		pluginsLog: resolvedPluginsLog,
		minimumsOf,
		fileOf,
	});
	problems.push(...own.titleIssues, ...own.problems);
	const { report, observed } = own;

	const header = (run, workflow) =>
		`${workflow.file} run ${run.databaseId}, attempt ${run.attempt} (${run.event} on ${run.headBranch} at ${String(run.headSha).slice(0, 8)}), ${run.url}: ${run.jobs.map((job) => `${job.name} ${job.conclusion || job.status}`).join(', ')}`;
	return {
		problems,
		observed,
		report: [
			`Repository ${REPOSITORY}`,
			header(loam, WORKFLOWS.loam),
			header(ci, WORKFLOWS.ci),
			...(withDesktop ? [header(desktop, WORKFLOWS.desktop)] : []),
			...(withPlugins ? [header(plugins, WORKFLOWS.plugins)] : []),
			...report,
		],
	};
}

const RUN_FIELDS =
	'databaseId,workflowName,event,headBranch,headSha,status,conclusion,attempt,url,jobs';

function gh(args) {
	return execFileSync('gh', args, { encoding: 'utf8', maxBuffer: 1024 * 1024 * 1024 });
}

/** A run as `gh run view` gives it, with its repository and workflow file from the Actions API. */
export function fetchRun(id) {
	const run = JSON.parse(gh(['run', 'view', id, '--repo', REPOSITORY, '--json', RUN_FIELDS]));
	const api = JSON.parse(
		gh([
			'api',
			`repos/${REPOSITORY}/actions/runs/${id}`,
			'--jq',
			'{path: .path, repository: .repository.full_name}',
		])
	);
	return { ...run, path: api.path.replace(/@.*$/, ''), repository: api.repository };
}

/** The runs and their logs: desktop as the third id when given, plugins as the fourth when given. */
export function fetchRuns(loamId, ciId, desktopId, pluginsId) {
	return {
		loam: fetchRun(loamId),
		ci: fetchRun(ciId),
		log: gh(['run', 'view', loamId, '--repo', REPOSITORY, '--log']),
		...(desktopId === undefined
			? {}
			: {
					desktop: fetchRun(desktopId),
					desktopLog: gh(['run', 'view', desktopId, '--repo', REPOSITORY, '--log']),
				}),
		...(pluginsId === undefined
			? {}
			: {
					plugins: fetchRun(pluginsId),
					pluginsLog: gh(['run', 'view', pluginsId, '--repo', REPOSITORY, '--log']),
				}),
	};
}

const USAGE = [
	'usage: node scripts/loam-exit-check.mjs <loam run id> <ci run id> [--phase 2|3|4 | --phase 5 --milestone c | --phase 6 --milestone m1] [--allow-rerun] [--print-minimums]',
	'       node scripts/loam-exit-check.mjs <loam run id> <ci run id> <loam-desktop run id> [--phase 5 --milestone a | --phase 6 | --phase 7 | --phase 8] [--allow-rerun] [--print-minimums]',
	'       node scripts/loam-exit-check.mjs <loam run id> <ci run id> <loam-desktop run id> <loam-plugins run id> --phase 5 [--milestone b] [--allow-rerun] [--print-minimums]',
].join('\n');

/**
 * The arguments, or null when they are not the usage's: two run ids, three for a phase that reads the
 * desktop run (`--phase 5 --milestone a`, `--phase 6`, `--phase 7`, `--phase 8`), or four for one that also reads the plugins run,
 * and each flag at most once; `--milestone` only with `--phase 5` or `6`. Phase 5 runs whole without
 * `--milestone` (four ids), and phase 6 runs whole without `--milestone` (three ids). A milestone is the
 * table's `'<phase>-<milestone>'`.
 */
export function parseArgs(argv) {
	// Each flag's value is read where the flag stands in `argv`, before anything is removed, so one flag
	// never takes a value that followed another.
	const taken = new Set();
	const take = (flag, values) => {
		const at = argv.indexOf(flag);
		if (at === -1) return undefined;
		const value = argv[at + 1];
		taken.add(at).add(at + 1);
		if (!values.includes(value) || argv.indexOf(flag, at + 1) !== -1) return null;
		return value;
	};
	const phaseValue = take('--phase', ['2', '3', '4', '5', '6', '7', '8']);
	const milestone = take('--milestone', Object.values(PHASE_MILESTONES).flat());
	if (phaseValue === null || milestone === null) return null;
	const rest = argv.filter((_, index) => !taken.has(index));
	const milestones = PHASE_MILESTONES[phaseValue];
	if (milestone !== undefined && !milestones?.includes(milestone)) return null;
	const phase =
		phaseValue === undefined
			? 2
			: milestone !== undefined
				? `${phaseValue}-${milestone}`
				: Number(phaseValue);
	if (!Object.hasOwn(PHASES, phase)) return null;
	const args = rest.filter((arg) => !arg.startsWith('--'));
	const flags = rest.filter((arg) => arg.startsWith('--'));
	const unknown = flags.filter((flag) => !['--allow-rerun', '--print-minimums'].includes(flag));
	const ids =
		2 + (PHASES[phase].desktop === true ? 1 : 0) + (PHASES[phase].plugins === true ? 1 : 0);
	if (args.length !== ids || args.some((arg) => !/^\d+$/.test(arg)) || unknown.length > 0)
		return null;
	if (new Set(flags).size !== flags.length) return null;
	return {
		ids: args,
		phase,
		allowRerun: flags.includes('--allow-rerun'),
		printMinimums: flags.includes('--print-minimums'),
	};
}

function main(argv) {
	const parsed = parseArgs(argv);
	if (!parsed) {
		console.error(USAGE);
		return 2;
	}
	const { problems, report, observed } = checkExit({
		...fetchRuns(...parsed.ids),
		phase: parsed.phase,
		allowRerun: parsed.allowRerun,
	});
	console.log(report.join('\n'));
	if (parsed.printMinimums)
		console.log(
			`\nThe counts observed, for ${PHASES[parsed.phase].minimumsFile}:\n${JSON.stringify(minimumsShape(parsed.phase, observed), null, '\t')}`
		);
	if (problems.length > 0) {
		console.error(`\nThe exit check fails, ${problems.length} problem(s):`);
		for (const problem of problems) console.error(`- ${problem}`);
		return 1;
	}
	console.log('\nThe exit check passes: every job a success, every row passing where it names.');
	return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
	process.exitCode = main(process.argv.slice(2));
