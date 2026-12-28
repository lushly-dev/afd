/**
 * P2-E14, P3-E16, P4-E16, P6-E8, phase 5's milestones and phase 7's exit (step 18): the exit check over recorded runs. The fixtures in loam-exit-check/ are a manual run of each
 * workflow on one commit, every job a success, the Loam run's log in `gh run view --log`'s layout, with
 * Vitest's verbose and node's spec reporters as each step prints them, colour included, and the minimum
 * counts that log meets exactly.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import test from 'node:test';
import {
	checkExit,
	checkRun,
	LOCATIONS,
	MINIMUMS_FILE,
	minimumsArePlaceholders,
	minimumsShape,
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
	PHASES,
	parseArgs,
	ROWS,
	readBudget,
	readBudgetWithin,
	readMinimums,
	readTitles,
	resolveLogSteps,
	WORKFLOWS,
} from './loam-exit-check.mjs';

const root = join(import.meta.dirname, '..');
const fixture = (name) => readFileSync(join(import.meta.dirname, 'loam-exit-check', name), 'utf8');
const runs = () => ({
	loam: JSON.parse(fixture('loam-run.json')),
	ci: JSON.parse(fixture('ci-run.json')),
	log: fixture('loam-run-log.txt'),
	minimums: JSON.parse(fixture('minimums.json')),
});
const E = '\u001b';
const line = (location, text) =>
	`${location.job}\t${location.step}\t2026-11-10T09:30:00.0000000Z ${text}`;
const unit = (text) => line(LOCATIONS.units, `endpoints/loam/packages/kernel test:    ${text}`);
const problemsOf = (input) => checkExit(input).problems;
const job = (run, name) => run.jobs.find((entry) => entry.name === name);
const without = (log, text) =>
	log
		.split('\n')
		.filter((entry) => !entry.includes(text))
		.join('\n');

test('P2-E14: all green passes, reporting the repository, each run and each row where it ran', () => {
	const { problems, report, observed } = checkExit(runs());
	assert.deepEqual(problems, []);
	assert.equal(report[0], 'Repository lushly-dev/afd');
	assert.match(
		report[1],
		/^loam\.yml run 42700000001, attempt 1 \(workflow_dispatch on main at 01234567\), https:\/\/github\.com\/lushly-dev\/afd\/actions\/runs\/42700000001: /
	);
	assert.match(report[1], /Mounted against Umbel success/);
	assert.match(report[2], /TypeScript \(Node 22\.x\) success/);
	assert.ok(report.includes('P2-E13: Chromium 3; Mounted 1; Units 1'));
	assert.ok(report.includes('P2-D5: Units 1; Chromium 1; Editor walk 1'));
	assert.ok(report.includes('P2-E14: this check'));
	assert.match(
		report.find((entry) => entry.startsWith('P2-E2:')),
		/^P2-E2: Bundle budget JavaScript, minified 286084 of 300000, JavaScript, gzip 88196 of 91000; Chromium 1; AFD's lean path 2$/
	);
	assert.equal(report.length, 3 + ROWS.length);
	assert.deepEqual(observed, runs().minimums);
});

test('P2-E14: a skipped job fails, by name', () => {
	const input = runs();
	job(input.loam, 'Mounted against Umbel').conclusion = 'skipped';
	assert.deepEqual(problemsOf(input), [
		'loam.yml run 42700000001: job "Mounted against Umbel" is skipped, not success',
	]);
});

test('P2-E14: a cancelled job fails, in either run', () => {
	const input = runs();
	job(input.ci, 'TypeScript (Node 24.x)').conclusion = 'cancelled';
	assert.deepEqual(problemsOf(input), [
		'ci.yml run 42700000002: job "TypeScript (Node 24.x)" is cancelled, not success',
	]);
});

test('P2-E14: a missing or renamed job fails', () => {
	const input = runs();
	input.loam.jobs = input.loam.jobs.filter((entry) => entry.name !== 'Editor walk');
	job(input.ci, 'TypeScript (Node 22.x)').name = 'TypeScript (Node 20.x)';
	const problems = problemsOf(input);
	// The fixture is from before the shards (#902): without its walk it is no older run, so today's is asked for.
	assert.ok(
		problems.includes('loam.yml run 42700000001: job "Editor walk, shard 1 of 3" is missing')
	);
	assert.ok(problems.includes('ci.yml run 42700000002: job "TypeScript (Node 22.x)" is missing'));
	assert.ok(
		problems.includes(
			'ci.yml run 42700000002: job "TypeScript (Node 20.x)" is not one the check knows'
		)
	);
});

test('P2-E14: a run that did not conclude success fails, whatever its jobs say', () => {
	const input = runs();
	input.loam.conclusion = 'failure';
	assert.deepEqual(problemsOf(input), ['loam.yml run 42700000001 concluded failure, not success']);
});

test('P2-E14: a re-run fails unless --allow-rerun accepts it', () => {
	const input = runs();
	input.ci.attempt = 2;
	assert.deepEqual(problemsOf(input), [
		"ci.yml run 42700000002 is attempt 2: a re-run can hide its first attempt's failure; pass --allow-rerun to accept it",
	]);
	assert.deepEqual(problemsOf({ ...input, allowRerun: true }), []);
	assert.match(checkExit({ ...input, allowRerun: true }).report[2], /, attempt 2 /);
});

test('P2-E14: a run of another repository or another workflow file fails', () => {
	const input = runs();
	input.loam.repository = 'someone/afd';
	input.ci.path = '.github/workflows/ci-copy.yml';
	assert.deepEqual(problemsOf(input), [
		'loam.yml run 42700000001 is in someone/afd, not lushly-dev/afd',
		'ci.yml run 42700000002 ran .github/workflows/ci-copy.yml, not .github/workflows/ci.yml',
	]);
});

test('P2-E14: a row with no passing title fails, naming the row and where it was looked for', () => {
	const input = runs();
	input.log = without(input.log, 'P2-E5:');
	assert.deepEqual(problemsOf(input), [
		'P2-E5: no passing title in Units ("Build, unit and Chromium", step "Unit suites with coverage")',
	]);
});

test('P2-E14: a count below its committed minimum fails, and so does a place with none recorded', () => {
	const input = runs();
	input.minimums.E5.units = 3;
	delete input.minimums.D7;
	assert.deepEqual(problemsOf(input), [
		`P2-E5: 2 passing titles in Units, fewer than the 3 ${MINIMUMS_FILE} records`,
		`P2-D7: ${MINIMUMS_FILE} records no minimum for Chromium`,
	]);
});

test('P2-E14: the committed minimums name every row and place the table does, each at least 1', () => {
	const minimums = readMinimums();
	for (const { row, in: places } of ROWS)
		for (const key of places)
			if (LOCATIONS[key].evidence !== 'budget')
				assert.ok(minimums[row]?.[key] >= 1, `P2-${row} ${key}: ${minimums[row]?.[key]}`);
	assert.deepEqual(
		Object.keys(minimums),
		ROWS.filter(({ in: places }) => places.length > 0).map(({ row }) => row)
	);
});

test('P2-E14: a title passing only in the wrong job does not count', () => {
	const input = runs();
	input.log = input.log.replaceAll(
		`Mounted against Umbel\t${LOCATIONS.mounted.step}\t`,
		`Build, unit and Chromium\t${LOCATIONS.chromium.step}\t`
	);
	const problems = problemsOf(input);
	assert.ok(problems.some((entry) => entry.startsWith('P2-E6: no passing title in Mounted')));
	// E13 passes in Mounted only through phase 1's mounted tests, so it fails there too.
	assert.ok(problems.some((entry) => entry.startsWith('P2-E13: no passing title in Mounted')));
	assert.equal(problems.length, 2);
});

test('P2-E14: a row that names two steps of one job needs a pass in each', () => {
	const input = runs();
	input.log = input.log
		.split('\n')
		.filter((entry) => !(entry.includes('P2-E11:') && entry.includes(`\t${LOCATIONS.lean.step}\t`)))
		.join('\n');
	assert.deepEqual(problemsOf(input), [
		`P2-E11: no passing title in AFD's lean path ("Build, unit and Chromium", step "AFD's lean path")`,
	]);
});

test('P2-E14: only a result line counts, and only a title that starts a title segment', () => {
	const input = runs();
	input.log = `${without(input.log, 'P2-E5:')}\n${[
		// Console output, a test's stdout header, a mark with no test file, and a mention mid-title.
		unit('P2-E5: the scope over MCP passed ✓'),
		unit('stdout | src/mcp-scope.test.ts > P2-E5: the scope over MCP > lists the tools'),
		unit('✓ P2-E5: the scope over MCP 12ms'),
		unit('✓ src/mcp-scope.test.ts > the scope, as P2-E5: says > lists the tools 12ms'),
		// node's shape counts in the lean-path step alone.
		line(LOCATIONS.units, `${E}[32m✔ P2-E5: the scope over MCP (0.4ms)${E}[39m`),
	].join('\n')}`;
	assert.deepEqual(problemsOf(input), [
		'P2-E5: no passing title in Units ("Build, unit and Chromium", step "Unit suites with coverage")',
	]);
});

test('P2-E14: a skipped title fails, from Vitest and from node', () => {
	const input = runs();
	input.log += [
		'',
		line(
			LOCATIONS.chromium,
			`   ${E}[33m↓${E}[39m test/browser/scope/rail.test.ts > P2-E3: two projects > P2-E3: keeps focus`
		),
		line(
			LOCATIONS.lean,
			`${E}[90m﹣ P2-E11: Loam's profile admits nothing (0.03ms) # SKIP${E}[39m`
		),
	].join('\n');
	const problems = problemsOf(input);
	assert.equal(problems.length, 2);
	assert.match(
		problems[0],
		/^P2-E3 is marked skip in "Build, unit and Chromium", step "Chromium suite/
	);
	assert.match(
		problems[1],
		/^P2-E11 is marked skip in "Build, unit and Chromium", step "AFD's lean path"/
	);
});

test('P2-E14: a todo title fails, though node marks it as passing', () => {
	const input = runs();
	input.log += [
		'',
		unit('□ src/a.test.ts > P2-D4: later'),
		line(LOCATIONS.lean, `${E}[32m✔ P2-E11: a todo (0.04ms) # TODO${E}[39m`),
	].join('\n');
	const problems = problemsOf(input);
	assert.equal(problems.length, 2);
	assert.match(problems[0], /^P2-D4 is marked todo/);
	assert.match(problems[1], /^P2-E11 is marked todo/);
});

test("P2-E14: node's expected failure fails, though it prints a pass mark", () => {
	const input = runs();
	input.log += `\n${line(LOCATIONS.lean, `${E}[32m✔ P2-E11: expected (0.24ms) # EXPECTED FAILURE${E}[39m`)}`;
	assert.deepEqual(
		problemsOf(input).map((entry) => entry.slice(0, 40)),
		['P2-E11 is marked expected failure in "Bu']
	);
});

test('P2-E14: a title that passed only on a retry fails, as Vitest prints it', () => {
	const input = runs();
	// Vitest's verbose line for a test that failed, then passed on its retry.
	input.log += `\n${line(LOCATIONS.chromium, `   ${E}[32m✓${E}[39m test/browser/x.test.ts > P2-D7: one model${E}[2m 1503${E}[22m${E}[2mms${E}[22m${E}[33m (retry x1)${E}[39m`)}`;
	assert.deepEqual(
		problemsOf(input).map((entry) => entry.slice(0, 22)),
		['P2-D7 is marked retrie']
	);
});

test('P2-E14: a failed title fails, though its job passed', () => {
	const input = runs();
	input.log += `\n${line(LOCATIONS.chromium, `   ${E}[31m×${E}[39m test/x.test.ts > P2-D7: one model 12ms`)}`;
	assert.deepEqual(
		problemsOf(input).map((entry) => entry.slice(0, 22)),
		['P2-D7 is marked fail i']
	);
});

test('P2-E14: a result line with a mark the check does not know fails, so a new format fails closed', () => {
	const input = runs();
	input.log += [
		'',
		unit('✗ src/a.test.ts > P2-E4: a new mark 3ms'),
		line(LOCATIONS.lean, '★ P2-E11: a new mark (0.5ms)'),
	].join('\n');
	assert.deepEqual(
		problemsOf(input).map((entry) => entry.slice(0, 32)),
		['P2-E4 is marked unknown mark "✗"', 'P2-E11 is marked unknown mark "★']
	);
});

test('P2-E14: a push run fails, as one whose gates may have skipped work', () => {
	const input = runs();
	input.loam.event = 'push';
	input.ci.headBranch = 'lush/branch';
	assert.deepEqual(problemsOf(input), [
		'loam.yml run 42700000001 was triggered by push, not workflow_dispatch, so its gates were not all open',
		'ci.yml run 42700000002 ran on lush/branch, not main',
	]);
});

test('P2-E14: runs of different commits, swapped runs, and a missing or failed step each fail', () => {
	const swapped = runs();
	[swapped.loam, swapped.ci] = [swapped.ci, swapped.loam];
	assert.ok(problemsOf(swapped).includes('loam.yml run 42700000002 is a run of "CI", not "Loam"'));

	const commits = runs();
	commits.ci.headSha = 'f'.repeat(40);
	assert.deepEqual(problemsOf(commits), [
		`the runs are of different commits: loam.yml ${'0123456789abcdef'.repeat(2)}01234567, ci.yml ${'f'.repeat(40)}`,
	]);

	const steps = runs();
	const loamJob = job(steps.loam, 'Build, unit and Chromium');
	loamJob.steps = loamJob.steps.filter((step) => step.name !== "AFD's lean path");
	loamJob.steps.find((step) => step.name === 'Bundle budget').conclusion = 'skipped';
	const problems = problemsOf(steps);
	assert.ok(
		problems.includes(
			`AFD's lean path: job "Build, unit and Chromium" has no step "AFD's lean path"`
		)
	);
	assert.ok(problems.includes('Bundle budget: step "Bundle budget" is skipped, not success'));
});

test('P2-E14: the budget rows are read from the budget step: present, at their ceilings, within them', () => {
	const input = runs();
	assert.deepEqual(readBudget(input.log).problems, []);
	input.log = input.log
		.replace(
			/JavaScript, minified {2,}286,084 {2,}of 300,000 {2,}95%/,
			'JavaScript, minified  301,000  of 300,000  OVER'
		)
		.replace(/JavaScript, gzip {2,}88,196 {5}of 91,000/, 'JavaScript, gzip  88,196  of 95,000');
	assert.deepEqual(readBudget(input.log).problems, [
		'Bundle budget: "JavaScript, minified" is 301000, over 300000',
		'Bundle budget: "JavaScript, gzip" is held to 95000, not 91000',
	]);
	assert.deepEqual(readBudget('').problems, [
		'Bundle budget: no "JavaScript, minified" row in the step\'s log',
		'Bundle budget: no "JavaScript, gzip" row in the step\'s log',
	]);
});

test("P2-E14: a test claims its own title's rows, else its nearest describe's", () => {
	const titles = readTitles(fixture('loam-run-log.txt'));
	// Console lines that name a row are not results.
	assert.ok(!titles.some((title) => /grew the journal|first-contentful-paint/.test(title.text)));
	// Its own title claims its rows; its describe, phase 0's E9, claims none for it.
	assert.deepEqual(titles.find((title) => title.text.includes('A1 to A3')).rows, [
		'E2',
		'D9',
		'E13',
	]);
	// A test with no row of its own takes its nearest describe's, here in a browser project's line.
	assert.deepEqual(titles.find((title) => title.text.includes('IndexedDbAdapter')).rows, ['E13']);
	assert.deepEqual(
		readTitles(unit('✓ src/a.test.ts > P2-E3: a scenario > P2-E11: loads both versions 1ms'))[0]
			.rows,
		['E11']
	);
	assert.ok(titles.every((title) => title.status === 'pass'));
});

test("P2-E14: the row table is the specifications' Job columns", () => {
	const table = (path) =>
		readFileSync(join(root, path), 'utf8')
			.split('\n')
			.filter((entry) => /^\| [ED]\d+ \|/.test(entry))
			.map((entry) => entry.split(' | '));
	const rows = [
		...table('endpoints/loam/docs/phases/2-scope-projects/spec.md'),
		...table('endpoints/loam/docs/phases/2-documents/spec.md'),
	].map(([id, , jobs]) => {
		const places = [];
		for (const [pattern, key] of [
			[/Bundle budget/, 'budget'],
			[/\bUnits\b/, 'units'],
			[/\bChromium\b/, 'chromium'],
			[/AFD's lean path/, 'lean'],
			[/\bMounted\b/, 'mounted'],
			[/Editor walk/, 'walk'],
		])
			if (pattern.test(jobs)) places.push(key);
		return [id.slice(2), places.sort()];
	});
	assert.equal(rows.length, 24);
	assert.deepEqual(
		ROWS.map(({ row, in: places }) => [
			row,
			// The walk left the Chromium step for a job of its own after D5's row was written.
			places.filter((key) => !(row === 'D5' && key === 'walk')).sort(),
		]),
		rows
	);
});

test("P6-E8: the desktop workflow's jobs are loam-desktop.yml's, by name", () => {
	const desktop = readFileSync(join(root, '.github/workflows', WORKFLOWS.desktop.file), 'utf8');
	assert.match(desktop, new RegExp(`^name: ${WORKFLOWS.desktop.name}$`, 'm'));
	const jobs = desktop
		.slice(desktop.indexOf('\njobs:\n'))
		.split(/\n(?= {2}[\w-]+:\n)/)
		.slice(1)
		.map((block) => /^ {4}name: (.+)$/m.exec(block)?.[1]);
	assert.deepEqual(jobs, WORKFLOWS.desktop.jobs);
	assert.match(desktop, /^ {6}- name: Desktop suite under tauri-driver$/m);
});

test("P2-E14: the jobs and steps the check reads are loam.yml's, loam-desktop.yml's, loam-plugins.yml's and ci.yml's", () => {
	const jobsOf = (file) => {
		const text = readFileSync(join(root, '.github/workflows', file), 'utf8');
		return text
			.slice(text.indexOf('\njobs:\n'))
			.split(/\n(?= {2}[\w-]+:\n)/)
			.slice(1)
			.flatMap((block) => {
				const name = /^ {4}name: (.+)$/m.exec(block)?.[1];
				const steps = [...block.matchAll(/^ {6}- name: (.+)$/gm)].map((match) => match[1]);
				// A sharded job is one job for each shard of its matrix (#902), by the name GitHub gives each.
				const shards = /^ {8}shard: \[([\d, ]+)\]$/m.exec(block)?.[1].split(', ');
				// So is a job with one named leg for each system.
				const names = [...block.matchAll(/^ {10}- name: (.+)$/gm)].map((match) => match[1]);
				const legs = shards ?? (names.length > 0 ? names : ['']);
				return legs.map((leg) => ({
					name: name.replace(/\$\{\{ matrix\.(?:shard|name) \}\}/, leg),
					steps,
				}));
			});
	};
	const jobs = jobsOf(WORKFLOWS.loam.file);
	assert.deepEqual(
		jobs.map((entry) => entry.name),
		WORKFLOWS.loam.jobs
	);
	const desktopJobs = jobsOf(WORKFLOWS.desktop.file);
	const pluginsJobs = jobsOf(WORKFLOWS.plugins.file);
	assert.deepEqual(
		pluginsJobs.map((entry) => entry.name),
		WORKFLOWS.plugins.jobs
	);
	const byWorkflow = { loam: jobs, desktop: desktopJobs, plugins: pluginsJobs };
	// Every place, in the workflow it names: a desktop place is loam-desktop.yml's, a plugins place loam-plugins.yml's.
	const workflows = new Set();
	for (const location of Object.values(LOCATIONS)) {
		const wf = location.workflow ?? 'loam';
		workflows.add(wf);
		for (const part of [location, ...(location.also ?? [])]) {
			const owner = byWorkflow[wf].find((entry) => entry.name === part.job);
			assert.ok(owner?.steps.includes(part.step), `${part.job}: ${part.step}`);
		}
	}
	assert.deepEqual([...workflows].sort(), ['desktop', 'loam', 'plugins']);
	const ci = readFileSync(join(root, '.github/workflows/ci.yml'), 'utf8');
	assert.match(ci, /^ {4}name: TypeScript \(Node \$\{\{ matrix\.node-version \}\}\)$/m);
	const manual = /workflow_dispatch'\)\n\s+&& '(\[[^']+\])'/.exec(ci)?.[1];
	assert.deepEqual(
		JSON.parse(manual).map((version) => `TypeScript (Node ${version})`),
		WORKFLOWS.ci.jobs
	);
});

// Phase 3's local part (`--phase 3`), over p3-loam-run.json and p3-loam-run-log.txt: the phase 2 fixture's
// run with the "AFD's identity path" step, and its log with D115's budget rows, section 13's chunk rows and
// one passing `P3-E<n>:` title or more in each place section 18 names, some in `gh run view --log`'s caret
// notation for colour (`^[[32m`), which it prints in place of the escape character.
const p3 = () => ({
	loam: JSON.parse(fixture('p3-loam-run.json')),
	ci: JSON.parse(fixture('ci-run.json')),
	log: fixture('p3-loam-run-log.txt'),
	phase: 3,
	minimums: JSON.parse(fixture('p3-minimums.json')).minimums,
	phase2Minimums: JSON.parse(fixture('minimums.json')),
});
const p3Problems = (input) => checkExit(input).problems;

test('P3-E16: all green passes, with each P3-E row where it ran and E12 as phase 2 rows', () => {
	const { problems, report, observed } = checkExit(p3());
	assert.deepEqual(problems, []);
	assert.ok(report.includes('P3-E1: Chromium 1; Units 1'));
	assert.ok(report.includes('P3-E9: Identity path 2'));
	assert.ok(report.includes('P3-E15: Chromium 1; Units 1'));
	assert.ok(report.includes('P3-E16: this check, both parts'));
	// Step 10's hosted part, after the local rows: E8's two cases left to the server and P3-H1 to P3-H5.
	for (const { row } of P3_HOSTED_ROWS) assert.ok(report.includes(`P3-${row}: Hosted 1`), row);
	assert.ok(report.includes('P3-E8: Units 2; Units, `identity/src/mcp-identity.test.ts` 1'));
	assert.match(
		report.find((entry) => entry.startsWith('P3-E10:')),
		/^P3-E10: Bundle budget JavaScript, minified 329804 of 330300, JavaScript, gzip 103590 of 103700, .*The chrome's `surfaces` chunk 96810 of 97000; Chromium 1$/
	);
	const e12 = report.indexOf(
		`P3-E12: phase 2's rows, in their places, at ${MINIMUMS_FILE}'s counts:`
	);
	assert.ok(e12 > 0);
	assert.deepEqual(
		report.slice(e12 + 1, e12 + 1 + ROWS.length).map((entry) => entry.slice(0, 9)),
		ROWS.map(({ row }) => `  P2-${row}:`.padEnd(9).slice(0, 9))
	);
	assert.ok(report.includes('  P2-E13: Chromium 3; Mounted 1; Units 1'));
	assert.equal(report.length, 3 + P3_ROWS.length + P3_HOSTED_ROWS.length + ROWS.length);
	assert.deepEqual(observed, p3().minimums);
});

test("P3-E16: the hosted part is phase 3's own: without its titles `--phase 3` fails by row and place, and phase 4's reuse never reads it", () => {
	const local = p3()
		.log.split('\n')
		.filter((line) => !line.includes('\tHosted criterion against the development profile\t'))
		.join('\n');
	const problems = p3Problems({ ...p3(), log: local });
	for (const { row } of P3_HOSTED_ROWS)
		assert.ok(
			problems.includes(
				`P3-${row}: no passing title in Hosted ("Hosted development profile", step "Hosted criterion against the development profile")`
			),
			row
		);
	assert.equal(problems.length, P3_HOSTED_ROWS.length);
	// A hosted title counts only in the hosted step: the same title in the Chromium step does not stand in for it.
	const moved = p3().log.replaceAll(
		'Hosted development profile\tHosted criterion against the development profile\t',
		"Build, unit and Chromium\tChromium suite against the built shell (phase 0's E1 to E10, phase 1's so far, A1 to A3; the walk is its own job)\t"
	);
	assert.ok(
		p3Problems({ ...p3(), log: moved }).includes(
			'P3-H1: no passing title in Hosted ("Hosted development profile", step "Hosted criterion against the development profile")'
		)
	);
});

test('P3-E16: phase 3 titles leave phase 2 reading as it was, and caret-notation colour is stripped', () => {
	assert.deepEqual(
		readTitles(fixture('p3-loam-run-log.txt')),
		readTitles(fixture('loam-run-log.txt'))
	);
	const titles = readTitles(fixture('p3-loam-run-log.txt'), 'P3');
	const identity = titles.filter((title) => title.step === LOCATIONS.identity.step);
	// One claimed by its describe, one by its own title; neither keeps a colour code.
	assert.deepEqual(
		identity.map((title) => title.rows),
		[['E9'], ['E9']]
	);
	assert.ok(titles.every((title) => !title.text.includes('^[') && title.status === 'pass'));
	// A chain claims each row it names; console output naming a row is no result.
	assert.deepEqual(titles.find((title) => title.text.includes('a join holds no token')).rows, [
		'E17',
		'E15',
	]);
	assert.ok(!titles.some((title) => title.text.includes('first paint requested')));
});

test('P3-E16: a P3 row with no passing title in a place it names fails, by name and place', () => {
	const input = p3();
	input.log = without(input.log, 'P3-E8: P3-E15:');
	assert.deepEqual(p3Problems(input), [
		'P3-E8: 1 passing titles in Units, fewer than the 2 loam-exit-check.p3.minimums.json records',
		'P3-E8: no passing title in Units, `identity/src/mcp-identity.test.ts` ("Build, unit and Chromium", step "Unit suites with coverage")',
		'P3-E15: no passing title in Units ("Build, unit and Chromium", step "Unit suites with coverage")',
	]);
});

test('P3-E16: E12 fails on any phase 2 row, against phase 2 minimums, prefixed P3-E12', () => {
	const input = p3();
	input.log = without(input.log, 'P2-E5:');
	input.phase2Minimums.D7.chromium = 2;
	assert.deepEqual(p3Problems(input), [
		'P3-E12: P2-E5: no passing title in Units ("Build, unit and Chromium", step "Unit suites with coverage")',
		`P3-E12: P2-D7: 1 passing titles in Chromium, fewer than the 2 ${MINIMUMS_FILE} records`,
	]);
});

test('P3-E16: a skipped, failed or retried title fails, of either phase', () => {
	const input = p3();
	input.log += [
		line(
			LOCATIONS.chromium,
			`   ${E}[33m↓${E}[39m test/browser/identity/oauth.test.ts > P3-E20: later`
		),
		line(LOCATIONS.identity, ' ^[[31m×^[[39m src/mcp-auth.test.ts^[[2m > ^[[22mP3-E9: refuses 4ms'),
		unit('✓ src/scope/scope.test.ts > P2-E4: passes on a retry 3ms (retry x1)'),
	].join('\n');
	assert.deepEqual(
		p3Problems(input).map((entry) => entry.slice(0, 26)),
		['P3-E20 is marked skip in "', 'P3-E9 is marked fail in "B', 'P2-E4 is marked retried in']
	);
});

test("P3-E16: the identity path's step is read: missing, it fails, and its titles count only there", () => {
	const input = p3();
	const loamJob = job(input.loam, 'Build, unit and Chromium');
	loamJob.steps = loamJob.steps.filter((step) => step.name !== LOCATIONS.identity.step);
	input.log = input.log.replaceAll(`\t${LOCATIONS.identity.step}\t`, `\t${LOCATIONS.units.step}\t`);
	assert.deepEqual(p3Problems(input), [
		`Identity path: job "Build, unit and Chromium" has no step "AFD's identity path"`,
		`P3-E9: no passing title in Identity path ("Build, unit and Chromium", step "AFD's identity path")`,
	]);
});

test("P3-E16: the budget is D115's: section 13's rows present and within the ceilings the script holds", () => {
	const input = p3();
	assert.deepEqual(readBudgetWithin(input.log, P3_BUDGET_ROWS).problems, []);
	const over = input.log.replace(
		/The `auth` chunk, Better Auth's client and `SessionSync`, minified 72,995 {5}of 73,200 {5}100%/,
		"The `auth` chunk, Better Auth's client and `SessionSync`, minified 73,995     of 73,200     OVER"
	);
	assert.deepEqual(readBudgetWithin(over, P3_BUDGET_ROWS).problems, [
		'Bundle budget: "The `auth` chunk, Better Auth\'s client and `SessionSync`, minified" is 73995, over 73200',
	]);
	// A row over its ceiling is refused, named or not.
	const css = `${input.log}\n${line(LOCATIONS.budget, 'CSS, minified, including loam-theme.css              10,600     of 10,500     OVER')}`;
	assert.deepEqual(readBudgetWithin(css, []).problems, [
		'Bundle budget: "CSS, minified, including loam-theme.css" is 10600, over 10500',
	]);
	input.log = without(input.log, 'The `sign-in` chunk');
	assert.deepEqual(p3Problems(input), [
		'P3-E10: Bundle budget: no "The `sign-in` chunk" row in the step\'s log',
	]);
	assert.deepEqual(readBudgetWithin('', ['JavaScript, gzip']).problems, [
		"Bundle budget: no budget row in the step's log",
		'Bundle budget: no "JavaScript, gzip" row in the step\'s log',
	]);
});

test('P3-E16: E12 reads P2-E2 under D115 too, so a first-paint row over its ceiling fails both', () => {
	const input = p3();
	input.log = input.log.replace(/329,804 {4}of 330,300 {4}100%/, '331,000    of 330,300    OVER');
	const problems = p3Problems(input);
	assert.deepEqual(problems, [
		'P3-E10: Bundle budget: "JavaScript, minified" is 331000, over 330300',
		'P3-E12: P2-E2: Bundle budget: "JavaScript, minified" is 331000, over 330300',
	]);
	// Phase 2's own check still holds its figures, unchanged.
	assert.ok(
		problemsOf({ ...runs(), log: fixture('p3-loam-run-log.txt') }).includes(
			'Bundle budget: "JavaScript, minified" is held to 330300, not 300000'.replace(/^/, 'P2-E2: ')
		)
	);
});

test('P3-E16: the committed phase 3 minimums name every row and place the table does, each at least 1', () => {
	const minimums = readMinimums(P3_MINIMUMS_FILE);
	// The local rows and step 10's hosted ones (E8's Hosted among them), each place at least 1.
	const rows = [...P3_ROWS, ...P3_HOSTED_ROWS];
	for (const { row, in: places } of rows)
		for (const key of places)
			if (LOCATIONS[key].evidence !== 'budget')
				assert.ok(minimums[row]?.[key] >= 1, `P3-${row} ${key}: ${minimums[row]?.[key]}`);
	assert.deepEqual(Object.keys(minimums), [
		...new Set(
			rows
				.filter(({ in: places }) => places.some((key) => LOCATIONS[key].evidence !== 'budget'))
				.map(({ row }) => row)
		),
	]);
});

test("P3-E16: the phase 3 row table is section 18's Place column", () => {
	const spec = readFileSync(join(root, 'endpoints/loam/docs/phases/3-identity/spec.md'), 'utf8');
	const rows = spec
		.split('\n')
		.filter((entry) => /^\| P3-[EH]\d+ \|/.test(entry))
		.map((entry) => entry.split(' | '))
		.map(([id, , place]) => {
			if (/Phase 2's places and minimums/.test(place)) return [id.slice(5), 'reuse'];
			if (/The exit step/.test(place)) return [id.slice(5), []];
			const places = [];
			for (const [pattern, key] of [
				[/\bBudget\b/, 'budget'],
				[/\bUnits\b/, 'units'],
				[/\bChromium\b/, 'chromium'],
				[/Identity path/, 'identity'],
				// A place that names its file: that file's titles are counted on their own too.
				[/identity\/src\/mcp-identity\.test\.ts/, 'handler'],
				[/\bHosted\b/, 'hosted'],
			])
				if (pattern.test(place)) places.push(key);
			return [id.slice(5), places.sort()];
		});
	assert.equal(rows.length, 25);
	// A row's places, its local ones and its hosted ones (step 10's) together, in section 18's order.
	const table = new Map(
		P3_ROWS.map(({ row, in: places, reuse }) => [row, reuse ? 'reuse' : [...places]])
	);
	for (const { row, in: places } of P3_HOSTED_ROWS)
		table.set(row, [...(table.get(row) ?? []), ...places]);
	assert.deepEqual(
		[...table].map(([row, places]) => [row, places === 'reuse' ? places : [...places].sort()]),
		rows
	);
	// The places table names each step the check reads, as LOCATIONS spells it.
	for (const key of ['units', 'chromium', 'identity', 'budget', 'mounted', 'walk', 'hosted'])
		assert.ok(spec.includes(`\`${LOCATIONS[key].step}\``), key);
});

test("P3-E9: every afd-server test file with a P3-E9 title runs in loam.yml's identity path, and all of afd-auth", () => {
	const loam = readFileSync(join(root, '.github/workflows/loam.yml'), 'utf8');
	const step = /- name: AFD's identity path\n {8}run: \|\n((?: {10}.+\n)+)/.exec(loam)?.[1] ?? '';
	const files = execFileSync(
		'git',
		['grep', '-l', 'P3-E9', '--', 'packages/server/src/*.test.ts'],
		{
			cwd: root,
			encoding: 'utf8',
		}
	)
		.split('\n')
		.filter(Boolean);
	assert.ok(files.length >= 5, files.join(', '));
	for (const file of files)
		assert.match(
			step,
			new RegExp(`afd-server exec vitest run .*\\b${file.slice('packages/server/'.length)}\\b`),
			file
		);
	assert.match(step, /pnpm -F @lushly-dev\/afd-auth exec vitest run --reporter=verbose/);
});

test('P3-E16: the arguments: two run ids, `--phase 2` or `3` at most once, and the known flags', () => {
	assert.deepEqual(parseArgs(['1', '2']), {
		ids: ['1', '2'],
		phase: 2,
		allowRerun: false,
		printMinimums: false,
	});
	assert.deepEqual(parseArgs(['--phase', '3', '1', '2', '--allow-rerun', '--print-minimums']), {
		ids: ['1', '2'],
		phase: 3,
		allowRerun: true,
		printMinimums: true,
	});
	for (const argv of [
		['1', '2', '--phase', '5'],
		['1', '2', '--phase'],
		['1', '2', '--phase', '3', '--phase', '3'],
		['1', '--phase', '3'],
		['1', '2', '--hosted'],
	])
		assert.equal(parseArgs(argv), null, argv.join(' '));
});

test("P3-E16: E8's place names its file: a kernel title cannot stand in for the handler's", () => {
	const input = p3();
	// The handler file's one E8 title moved to a kernel suite: Units still counts it, the handler place does not.
	input.log = input.log.replace(
		'endpoints/loam/packages/identity test:  ^[[32m✓^[[39m src/mcp-identity.test.ts',
		'endpoints/loam/packages/kernel test:  ^[[32m✓^[[39m src/late/agent-members.test.ts'
	);
	assert.deepEqual(p3Problems(input), [
		'P3-E8: no passing title in Units, `identity/src/mcp-identity.test.ts` ("Build, unit and Chromium", step "Unit suites with coverage")',
	]);
	assert.ok(
		checkExit(p3()).report.includes('P3-E8: Units 2; Units, `identity/src/mcp-identity.test.ts` 1')
	);
});

test('P3-E16: a budget row whose figure is not a number fails, as a row missing', () => {
	const input = p3();
	input.log = input.log.replace(
		/The `sign-in` chunk, `loam-sign-in-dialog`, minified 9,998 {6}of 10,500/,
		'The `sign-in` chunk, `loam-sign-in-dialog`, minified ,      of 10,500'
	);
	assert.deepEqual(readBudgetWithin(input.log, P3_BUDGET_ROWS).problems, [
		'Bundle budget: no "The `sign-in` chunk" row in the step\'s log',
	]);
});

test('P3-E16: a phase the check has no rows for is refused, not read as phase 2', () => {
	for (const phase of [1, 9])
		assert.throws(() => checkExit({ ...p3(), phase }), /no rows for phase/, String(phase));
});

// Phase 4 (`--phase 4`), over p3-loam-run.json and p4-loam-run-log.txt: phase 3's fixture log with section 14's
// chunk rows added to the budget step and one passing `P4-E<n>:` title in each place section 19 names.
const p4 = () => ({
	loam: JSON.parse(fixture('p3-loam-run.json')),
	ci: JSON.parse(fixture('ci-run.json')),
	log: fixture('p4-loam-run-log.txt'),
	phase: 4,
	minimums: JSON.parse(fixture('p4-minimums.json')).minimums,
	minimumsByPhase: { 3: JSON.parse(fixture('p3-minimums.json')).minimums },
	phase2Minimums: JSON.parse(fixture('minimums.json')),
});

test('P4-E16: all green passes, E11 withdrawn, E14 as phase 3 rows with phase 2 nested inside', () => {
	const { problems, report, observed } = checkExit(p4());
	assert.deepEqual(problems, []);
	assert.ok(report.includes('P4-E1: Chromium 1; Units 1'));
	assert.ok(report.includes('P4-E11: withdrawn, menus are deferred (section 9)'));
	assert.ok(report.includes('P4-E16: Units 1'));
	assert.match(
		report.find((entry) => entry.startsWith('P4-E12:')),
		/^P4-E12: Bundle budget JavaScript, minified 329804 of 330300, JavaScript, gzip 103590 of 103700, The kernel's `late` chunk 120358 of 120800, The kernel's `late-settings` chunk 123545 of 124000, The `settings` chunk 51512 of 52000, The chrome's `inbox` chunk 11941 of 12000, The chrome's `overlays` chunk 10758 of 11000, The kernel's `apps` chunks 437173 of 437500; Chromium 1$/
	);
	const e14 = report.indexOf(
		`P4-E14: phase 3's rows, in their places, at ${P3_MINIMUMS_FILE}'s counts:`
	);
	assert.ok(e14 > 0);
	assert.equal(report[e14 + 1], '  P3-E1: Chromium 1; Units 1');
	assert.ok(report.includes('  P3-E16: this check, the local part'));
	assert.ok(
		report.includes(`  P3-E12: phase 2's rows, in their places, at ${MINIMUMS_FILE}'s counts:`)
	);
	assert.ok(report.includes('    P2-E13: Chromium 3; Mounted 1; Units 1'));
	assert.equal(report.length, 3 + P4_ROWS.length + P3_ROWS.length + ROWS.length);
	// The counts observed are phase 4's own rows, the shape of its minimums file.
	assert.deepEqual(observed, p4().minimums);
});

test('P4-E16: a P4 row with no passing title in a place it names fails, by name and place', () => {
	const input = p4();
	input.log = without(input.log, 'P4-E9: a unit of E9');
	assert.deepEqual(problemsOf(input), [
		'P4-E9: no passing title in Units ("Build, unit and Chromium", step "Unit suites with coverage")',
	]);
	input.minimums.E2.units = 2;
	assert.ok(
		problemsOf(input).includes(
			`P4-E2: 1 passing titles in Units, fewer than the 2 ${P4_MINIMUMS_FILE} records`
		)
	);
});

test("P4-E16: a P4 title counts only in its row's places, and another phase's title never stands in for it", () => {
	const input = p4();
	input.log = [
		without(input.log, 'P4-E2: a unit of E2'),
		// E2's places are Units alone: a passing E2 title in Chromium is not counted.
		line(
			LOCATIONS.chromium,
			`   ${E}[32m✓${E}[39m test/browser/settings.test.ts > P4-E2: in the wrong place`
		),
		// Phase 3's E2, in E2's own place, is not phase 4's.
		unit("✓ src/late/settings.test.ts > P3-E2: not phase 4's E2 3ms"),
	].join('\n');
	assert.deepEqual(problemsOf(input), [
		'P4-E2: no passing title in Units ("Build, unit and Chromium", step "Unit suites with coverage")',
	]);
});

test("P4-E16: E14 reads phase 3's local rows alone: a skipped or failed hosted P3 title is phase 3's, never phase 4's", () => {
	const hosted = 'Hosted development profile\tHosted criterion against the development profile\t';
	for (const [mark, title] of [
		['↓', 'P3-H2: a skipped hosted title'],
		['×', 'P3-E8: a failed hosted case left to the server'],
	]) {
		const log = `${p4().log}\n${hosted}2026-11-22T16:40:00.0000001Z  ^[[33m${mark}^[[39m test/hosted/identity.test.ts^[[2m > ^[[22m${title}^[[32m 12^[[2mms^[[22m^[[39m\n`;
		assert.deepEqual(checkExit({ ...p4(), log }).problems, [], title);
		// The same title is phase 3's own problem, by condition 3.
		assert.ok(
			p3Problems({ ...p3(), log: `${p3().log}${log.slice(p4().log.length)}` }).some((problem) =>
				problem.includes(title)
			),
			title
		);
	}
});

test("P4-E16: E14 fails on any phase 3 row, and on phase 2's through phase 3's E12, each prefixed", () => {
	const input = p4();
	input.log = without(input.log, 'P3-E11:');
	input.phase2Minimums.D7.chromium = 2;
	assert.deepEqual(problemsOf(input), [
		'P4-E14: P3-E11: no passing title in Chromium ("Build, unit and Chromium", step "Chromium suite against the built shell (phase 0\'s E1 to E10, phase 1\'s so far, A1 to A3; the walk is its own job)"; or "Chromium suite, shard 2 of 4", step "Chromium suite against the built shell, one shard"; or "Chromium suite, shard 3 of 4", step "Chromium suite against the built shell, one shard"; or "Chromium suite, shard 4 of 4", step "Chromium suite against the built shell, one shard")',
		`P4-E14: P3-E12: P2-D7: 1 passing titles in Chromium, fewer than the 2 ${MINIMUMS_FILE} records`,
	]);
});

test('P4-E16: a skipped, failed or retried title fails, of phase 4 or of a phase E14 reuses', () => {
	const input = p4();
	input.log += [
		'',
		line(LOCATIONS.chromium, `   ${E}[33m↓${E}[39m test/browser/inbox.test.ts > P4-E6: later`),
		line(
			LOCATIONS.chromium,
			`   ${E}[33m↓${E}[39m test/browser/identity/oauth.test.ts > P3-E20: later`
		),
		unit('✓ src/scope/scope.test.ts > P2-E4: passes on a retry 3ms (retry x1)'),
	].join('\n');
	assert.deepEqual(
		problemsOf(input).map((entry) => entry.slice(0, 26)),
		['P4-E6 is marked skip in "B', 'P3-E20 is marked skip in "', 'P2-E4 is marked retried in']
	);
});

test("P4-E16: the budget is D115's: section 14's rows present and within the ceilings the script holds", () => {
	const input = p4();
	input.log = without(input.log, 'The `settings` chunk');
	assert.deepEqual(problemsOf(input), [
		'P4-E12: Bundle budget: no "The `settings` chunk" row in the step\'s log',
	]);
	const over = p4();
	over.log = over.log.replace(
		"The chrome's `inbox` chunk, the inbox section, minified 11,941     of 12,000     100%",
		"The chrome's `inbox` chunk, the inbox section, minified 12,941     of 12,000     OVER"
	);
	assert.ok(
		problemsOf(over).includes(
			'P4-E12: Bundle budget: "The chrome\'s `inbox` chunk, the inbox section, minified" is 12941, over 12000'
		)
	);
	assert.deepEqual(readBudgetWithin(fixture('p4-loam-run-log.txt'), P4_BUDGET_ROWS).problems, []);
});

test("P4-E16: the phase 4 row table is section 19's Place column", () => {
	const spec = readFileSync(join(root, 'endpoints/loam/docs/phases/4-settings/spec.md'), 'utf8');
	const rows = spec
		.split('\n')
		.filter((entry) => /^\| P4-E\d+ \|/.test(entry))
		.map((entry) => entry.split(' | '))
		.map(([id, criterion, place]) => {
			if (/^Withdrawn$/.test(criterion)) return [id.slice(5), 'withdrawn'];
			if (/Earlier phases' places/.test(place)) return [id.slice(5), 'reuse'];
			const places = [];
			for (const [pattern, key] of [
				[/\bBudget\b/, 'budget'],
				[/\bUnits\b/, 'units'],
				[/\bChromium\b/, 'chromium'],
			])
				if (pattern.test(place)) places.push(key);
			return [id.slice(5), places.sort()];
		});
	assert.equal(rows.length, 17);
	assert.deepEqual(
		P4_ROWS.map(({ row, in: places, reuse, withdrawn }) => [
			row,
			withdrawn ? 'withdrawn' : reuse ? 'reuse' : [...places].sort(),
		]),
		rows
	);
	assert.equal(P4_ROWS.find(({ row }) => row === 'E14').reuse, 3);
});

test('P4-E16: the committed phase 4 minimums name every row and place the table does, each at least 1', () => {
	const minimums = readMinimums(P4_MINIMUMS_FILE);
	for (const { row, in: places } of P4_ROWS)
		for (const key of places)
			if (LOCATIONS[key].evidence !== 'budget')
				assert.ok(minimums[row]?.[key] >= 1, `P4-${row} ${key}: ${minimums[row]?.[key]}`);
	assert.deepEqual(
		Object.keys(minimums),
		P4_ROWS.filter(({ in: places }) =>
			places.some((key) => LOCATIONS[key].evidence !== 'budget')
		).map(({ row }) => row)
	);
});

test('P4-E16: `--phase 4` is accepted, and every phase in the table has its rows, prefix and minimums file', () => {
	assert.equal(parseArgs(['--phase', '4', '1', '2']).phase, 4);
	for (const [id, phase] of Object.entries(PHASES)) {
		// A phase 6 milestone's key is `6-<milestone>`, its prefix phase 6's.
		assert.equal(phase.prefix, `P${id.split('-')[0]}`);
		assert.ok(phase.rows.length > 0, id);
		assert.match(phase.minimumsFile, /^loam-exit-check\.(?:p\d\.)?minimums\.json$/);
		for (const { reuse } of phase.rows)
			if (reuse) assert.ok(Number(reuse) < Number.parseInt(id, 10), id);
	}
});

test("#2181: standalone phase 2 accepts the 2026-11-09 four-job loam.yml shape, while phases 3 and 4 require the current workflow's jobs", () => {
	const input = runs();
	input.loam.jobs = input.loam.jobs.filter((entry) =>
		WORKFLOWS.loam.phase2HistoricalJobs.includes(entry.name)
	);
	assert.deepEqual(problemsOf(input), []);
	// Dropping any one of those four jobs still fails closed.
	const missingWalk = {
		...input,
		loam: {
			...input.loam,
			jobs: input.loam.jobs.filter((entry) => entry.name !== 'Editor walk'),
		},
	};
	assert.ok(
		problemsOf(missingWalk).includes(
			'loam.yml run 42700000001: job "Editor walk, shard 1 of 3" is missing'
		)
	);
	// Phase 3 and phase 4 do not accept the four-job shape.
	const p3Input = p3();
	p3Input.loam.jobs = p3Input.loam.jobs.filter((entry) =>
		WORKFLOWS.loam.phase2HistoricalJobs.includes(entry.name)
	);
	const p3Issues = p3Problems(p3Input);
	for (const job of [
		'Merge queue paths',
		'Firefox suites',
		'WebKit suites',
		'Hosted development profile',
		'OCI image',
	]) {
		assert.ok(p3Issues.includes(`loam.yml run 42700000001: job "${job}" is missing`), job);
	}
	const p4Input = p4();
	p4Input.loam.jobs = p4Input.loam.jobs.filter((entry) =>
		WORKFLOWS.loam.phase2HistoricalJobs.includes(entry.name)
	);
	const p4Issues = problemsOf(p4Input);
	for (const job of [
		'Merge queue paths',
		'Firefox suites',
		'WebKit suites',
		'Hosted development profile',
		'OCI image',
	]) {
		assert.ok(p4Issues.includes(`loam.yml run 42700000001: job "${job}" is missing`), job);
	}
	// Duplicate job names on the current workflow shape are rejected too.
	const dup = runs();
	dup.loam.jobs = [...dup.loam.jobs, { ...dup.loam.jobs[0] }];
	assert.ok(
		problemsOf(dup).includes(
			`loam.yml run 42700000001: job "${dup.loam.jobs[0].name}" appears more than once`
		)
	);
});

test('#2181: resolveLogSteps rejects out-of-window timestamps, skipped steps, and sub-second jumps', () => {
	const run = {
		jobs: [
			{
				name: 'Build, unit and Chromium',
				steps: [
					{
						number: 1,
						name: 'Build',
						conclusion: 'success',
						startedAt: '2026-11-09T10:00:00Z',
						completedAt: '2026-11-09T10:00:10Z',
					},
					{
						number: 2,
						name: 'Skipped step',
						conclusion: 'skipped',
						startedAt: '2026-11-09T10:00:10Z',
						completedAt: '2026-11-09T10:00:10Z',
					},
					{
						number: 3,
						name: 'Wrong sub-second step',
						conclusion: 'success',
						startedAt: '2026-11-09T10:00:10Z',
						completedAt: '2026-11-09T10:00:10Z',
					},
					{
						number: 4,
						name: 'Loam unit tests',
						conclusion: 'success',
						startedAt: '2026-11-09T10:00:10Z',
						completedAt: '2026-11-09T10:00:20Z',
					},
				],
			},
		],
	};
	// Timestamp 5 minutes before the first step started stays UNKNOWN STEP (never credited to any step).
	const early =
		'Build, unit and Chromium\tUNKNOWN STEP\t2026-11-09T09:55:00.000Z ✓ src/scope.test.ts > P2-E5: forged 1ms';
	assert.equal(resolveLogSteps(early, run), early);
	// Timestamp after the last step ended stays UNKNOWN STEP.
	const late =
		'Build, unit and Chromium\tUNKNOWN STEP\t2026-11-09T10:05:00.000Z ✓ src/scope.test.ts > P2-E5: late 1ms';
	assert.equal(resolveLogSteps(late, run), late);
	// Single boundary at shared second 10:00:10 advances past Build into Wrong sub-second step (skipping
	// Skipped step), NOT all the way into Loam unit tests.
	const sharedSecond = [
		'Build, unit and Chromium\tUNKNOWN STEP\t2026-11-09T10:00:05.000Z building...',
		'Build, unit and Chromium\tUNKNOWN STEP\t2026-11-09T10:00:10.100Z ##[group]Run wrong-step',
		'Build, unit and Chromium\tUNKNOWN STEP\t2026-11-09T10:00:10.200Z ✓ src/scope.test.ts > P2-E5: wrong 1ms',
		'Build, unit and Chromium\tUNKNOWN STEP\t2026-11-09T10:00:10.500Z ##[group]Run unit-tests',
		'Build, unit and Chromium\tUNKNOWN STEP\t2026-11-09T10:00:11.000Z ✓ src/scope.test.ts > P2-E5: real 1ms',
	].join('\n');
	const resolved = resolveLogSteps(sharedSecond, run).split('\n');
	assert.ok(resolved[0].startsWith('Build, unit and Chromium\tBuild\t'));
	assert.ok(resolved[2].startsWith('Build, unit and Chromium\tWrong sub-second step\t'));
	assert.ok(resolved[4].startsWith('Build, unit and Chromium\tLoam unit tests\t'));
});

test('#2181: UNKNOWN STEP log lines resolve from step timestamps and group boundaries without overriding named steps', () => {
	const loam = {
		jobs: [
			{
				name: 'Build, unit and Chromium',
				steps: [
					{
						number: 1,
						name: 'Unit suites with coverage',
						startedAt: '2026-11-09T21:27:06Z',
						completedAt: '2026-11-09T21:27:51Z',
					},
					{
						number: 2,
						name: "AFD's lean path",
						startedAt: '2026-11-09T21:27:51Z',
						completedAt: '2026-11-09T21:27:55Z',
					},
				],
			},
		],
	};
	const raw = [
		'Build, unit and Chromium\tUNKNOWN STEP\t2026-11-09T21:27:16.100Z endpoints/loam/packages/kernel test: ✓ src/a.test.ts > P2-E5: passes 1ms',
		'Build, unit and Chromium\tUNKNOWN STEP\t2026-11-09T21:27:51.100Z endpoints/loam/packages/kernel test: ✓ src/b.test.ts > P2-E4: last unit line in shared second 1ms',
		'Build, unit and Chromium\tUNKNOWN STEP\t2026-11-09T21:27:51.900Z ##[group]Run pnpm -F @lushly-dev/afd-server exec vitest run',
		'Build, unit and Chromium\tUNKNOWN STEP\t2026-11-09T21:27:52.100Z ✔ P2-E11: manifest passes (1ms)',
		'Build, unit and Chromium\tWrong Step\t2026-11-09T21:27:16.200Z endpoints/loam/packages/kernel test: ✓ src/c.test.ts > P2-E5: stays in named step 1ms',
	].join('\n');
	const resolved = resolveLogSteps(raw, loam).split('\n');
	assert.equal(resolved[0].split('\t')[1], 'Unit suites with coverage');
	assert.equal(resolved[1].split('\t')[1], 'Unit suites with coverage');
	assert.equal(resolved[2].split('\t')[1], "AFD's lean path");
	assert.equal(resolved[3].split('\t')[1], "AFD's lean path");
	// An explicit step name is never rewritten.
	assert.equal(resolved[4].split('\t')[1], 'Wrong Step');
});

test('checkRun accepts reusable queue job names and skipped pull-request-only jobs on manual runs', () => {
	const loamRun = JSON.parse(fixture('loam-run.json'));
	loamRun.jobs[0].name = 'Merge queue paths / Merge queue paths';
	// The fixture is from before the shards (#902): its list is accepted only as a historical one.
	assert.deepEqual(
		checkRun(loamRun, WORKFLOWS.loam, { historicalJobs: [WORKFLOWS.loam.beforeShardsJobs] }),
		[]
	);
	assert.deepEqual(checkRun(loamRun, WORKFLOWS.loam), [
		...[
			...LOCATIONS.chromium.also.map((part) => part.job),
			LOCATIONS.walk.job,
			...LOCATIONS.walk.also.map((part) => part.job),
			'Editor walk (long), shard 1 of 3',
			'Editor walk (long), shard 2 of 3',
			'Editor walk (long), shard 3 of 3',
		].map((name) => `loam.yml run ${loamRun.databaseId}: job "${name}" is missing`),
		`loam.yml run ${loamRun.databaseId}: job "Editor walk" is not one the check knows`,
	]);
	// A run from between #902's shards and #875's long walk is accepted only as a historical list.
	const preLongWalk = {
		...loamRun,
		jobs: WORKFLOWS.loam.beforeLongWalkJobs.map((name) => ({ name, conclusion: 'success' })),
	};
	assert.deepEqual(
		checkRun(preLongWalk, WORKFLOWS.loam, {
			historicalJobs: [WORKFLOWS.loam.beforeLongWalkJobs],
		}),
		[]
	);
	assert.deepEqual(
		checkRun(preLongWalk, WORKFLOWS.loam),
		[1, 2, 3].map(
			(shard) =>
				`loam.yml run ${loamRun.databaseId}: job "Editor walk (long), shard ${shard} of 3" is missing`
		)
	);

	const ciRun = JSON.parse(fixture('ci-run.json'));
	ciRun.jobs.push({ name: 'Pull request title', conclusion: 'skipped' });
	assert.deepEqual(checkRun(ciRun, WORKFLOWS.ci), []);

	const failedPrTitle = JSON.parse(fixture('ci-run.json'));
	failedPrTitle.jobs.push({ name: 'Pull request title', conclusion: 'failure' });
	assert.match(
		checkRun(failedPrTitle, WORKFLOWS.ci).join('\n'),
		/pull-request-only job "Pull request title" is failure, not skipped/
	);
});

// Phase 6's milestone M1 (`--phase 6 --milestone m1`), over p6-loam-run.json and p6-loam-run-log.txt: the
// phase 3 fixture's run with the hosted job's unit and "AFD's host path" steps (D162), and a log with section 14's browser rows and one
// passing `P6-` title or more in each place section 19 names for M1's rows, in caret notation for colour.
const p6 = () => ({
	loam: JSON.parse(fixture('p6-loam-run.json')),
	ci: JSON.parse(fixture('ci-run.json')),
	log: fixture('p6-loam-run-log.txt'),
	phase: '6-m1',
	minimums: JSON.parse(fixture('p6-minimums.json')).minimums.m1,
});
const hosted = (text) =>
	line(LOCATIONS.hosted, ` ^[[32m✓^[[39m test/hosted/relay.test.ts^[[2m > ^[[22m${text}`);

test('P6-E8: M1 passes all green, with each of its rows where it ran and no other phase read', () => {
	const { problems, report, observed } = checkExit(p6());
	assert.deepEqual(problems, []);
	assert.deepEqual(report.slice(3), [
		'P6-E1: Units 1; Units, `loam-host` 1',
		'P6-E2: Units, `loam-host` 1',
		'P6-E3: Units 1; Units, `loam-host` 1',
		'P6-E4: Units 2',
		'P6-E5: Units 1; Units, `loam-host` 2',
		'P6-E7: Host path 2',
		'P6-E8: this check, milestone m1',
		"P6-E9: Bundle budget JavaScript, minified 333058 of 333400, JavaScript, gzip 104911 of 105000, The kernel's `late` chunk 124664 of 125200, The kernel's `late-hosted` chunk 6412 of 6500, The kernel's `apps` chunks 452033 of 452600; Chromium 1; Hosted 1",
		...['H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'H7', 'H8'].map((row) => `P6-${row}: Hosted 1`),
	]);
	assert.deepEqual(observed, p6().minimums);
	// No desktop run is read for a milestone, and a P2 title in the log is no P6 row.
	assert.ok(!report.some((entry) => /desktop|P2-/.test(entry)));
});

// #902: the Chromium suite runs in four jobs and the walk in three. A title counts toward its one place from any of
// its shards, and each shard's job must be there, pass and print a result.
const CHROMIUM = [LOCATIONS.chromium, ...LOCATIONS.chromium.also];
const WALK = [LOCATIONS.walk, ...LOCATIONS.walk.also];
const WALK_LONG = [1, 2, 3].map((shard) => `Editor walk (long), shard ${shard} of 3`);
/** A recorded run as today's workflow would run it: every Chromium title in shard 2, every walk title in shard 3. */
const sharded = (input) => {
	const step = (part) => ({ name: part.step, number: 6, conclusion: 'success' });
	input.loam.jobs = [
		...input.loam.jobs.filter((entry) => entry.name !== LOCATIONS.walk.before.job),
		...[...CHROMIUM.slice(1), ...WALK].map((part) => ({
			name: part.job,
			conclusion: 'success',
			steps: [step(part)],
		})),
		...WALK_LONG.map((name) => ({ name, conclusion: 'success' })),
	];
	const move = (from, to) => (entry) =>
		entry.startsWith(`${from.job}\t${from.step}\t`)
			? `${to.job}\t${to.step}\t${entry.slice(from.job.length + from.step.length + 2)}`
			: entry;
	input.log = [
		...input.log
			.split('\n')
			.map(move(LOCATIONS.chromium, CHROMIUM[1]))
			.map(move(LOCATIONS.walk.before, WALK[2])),
		...[...CHROMIUM, ...WALK].map((part) =>
			line(
				part,
				' ^[[32m✓^[[39m test/browser/other.test.ts^[[2m > ^[[22mno row of ours^[[32m 12^[[2mms'
			)
		),
	].join('\n');
	return input;
};
/** The run without one shard's output. */
const silenced = (input, part) => {
	input.log = input.log
		.split('\n')
		.filter((entry) => !entry.startsWith(`${part.job}\t${part.step}\t`))
		.join('\n');
	return input;
};

test('#902: a title in any shard of the Chromium suite or of the walk counts toward its place', () => {
	const { problems, report, observed } = checkExit(sharded(runs()));
	assert.deepEqual(problems, []);
	assert.ok(report.includes('P2-D5: Units 1; Chromium 1; Editor walk 1'));
	assert.deepEqual(observed, runs().minimums);
	assert.deepEqual(problemsOf(sharded(p6())), []);
	// Titles of one row in two shards of one place add up.
	const spread = sharded(runs());
	spread.log += [CHROMIUM[0], CHROMIUM[3], WALK[0]]
		.map((part, index) =>
			line(part, ` ^[[32m✓^[[39m test/browser/more.test.ts^[[2m > ^[[22mP2-D5: one more, ${index}`)
		)
		.map((entry) => `\n${entry}`)
		.join('');
	assert.ok(checkExit(spread).report.includes('P2-D5: Units 1; Chromium 3; Editor walk 2'));
});

test('#902: every shard must run and pass, and a sharded run is no older run', () => {
	// A job that is no shard is required of a sharded run as before.
	const imageless = sharded(runs());
	imageless.loam.jobs = imageless.loam.jobs.filter((entry) => entry.name !== 'OCI image');
	assert.ok(
		problemsOf(imageless).includes(
			`loam.yml run ${imageless.loam.databaseId}: job "OCI image" is missing`
		)
	);
	for (const part of [...CHROMIUM.slice(1), ...WALK]) {
		const failed = sharded(runs());
		job(failed.loam, part.job).steps[0].conclusion = 'failure';
		assert.ok(
			problemsOf(failed).some((problem) =>
				problem.endsWith(`step "${part.step}" is failure, not success`)
			),
			part.job
		);
		const missing = sharded(runs());
		missing.loam.jobs = missing.loam.jobs.filter((entry) => entry.name !== part.job);
		assert.ok(
			problemsOf(missing).includes(
				`loam.yml run ${missing.loam.databaseId}: job "${part.job}" is missing`
			),
			part.job
		);
	}
	// Without any of the Chromium shards it is still no run from before them.
	const none = sharded(runs());
	none.loam.jobs = none.loam.jobs.filter((entry) => !/^Chromium suite/.test(entry.name));
	assert.equal(problemsOf(none).filter((problem) => / is missing$/.test(problem)).length, 3);
});

test('#902: every shard must print a result, and a missing title names each shard of today', () => {
	for (const part of [...CHROMIUM, ...WALK]) {
		const place = WALK.includes(part) ? LOCATIONS.walk : LOCATIONS.chromium;
		assert.deepEqual(
			problemsOf(silenced(sharded(runs()), part)).filter((problem) =>
				/printed no Vitest result line/.test(problem)
			),
			[
				`${place.label}: step "${part.step}" of loam.yml's "${part.job}" printed no Vitest result line; ${place.silent}`,
			]
		);
	}
	assert.ok(
		problemsOf(silenced(sharded(runs()), WALK[2])).includes(
			`P2-D5: no passing title in Editor walk (${WALK.map((part) => `"${part.job}", step "${part.step}"`).join('; or ')})`
		)
	);
});

test('P6-E8: phase 6 rejects unknown milestones, and M1 lists the rows of 5.3', () => {
	assert.throws(() => checkExit({ ...p6(), phase: 9 }), /no rows for phase 9/);
	assert.throws(() => checkExit({ ...p6(), phase: '6-m2' }), /no rows for phase 6-m2/);
	assert.deepEqual(
		P6_M1_ROWS.map(({ row }) => row),
		['E1', 'E2', 'E3', 'E4', 'E5', 'E7', 'E8', 'E9', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'H7', 'H8']
	);
	const spec = readFileSync(join(root, 'endpoints/loam/docs/phases/6-hosts/spec.md'), 'utf8');
	assert.match(
		spec,
		/\*\*M1 is reached\*\* when P6-E1 to P6-E5, P6-E7 to P6-E9 and P6-H1 to P6-H8 pass on `main` in their places/
	);
});

test("P6-E8: M1's row table is section 19's Place column", () => {
	const spec = readFileSync(join(root, 'endpoints/loam/docs/phases/6-hosts/spec.md'), 'utf8');
	const places = new Map(
		spec
			.split('\n')
			.filter((entry) => /^\| P6-[EH]\d+ \|/.test(entry))
			.map((entry) => entry.split(' | '))
			.map(([id, , place]) => {
				if (/The exit step/.test(place)) return [id.slice(5), []];
				const keys = [];
				// "Units" is either half, `units` or `hostUnits` (D162), read as one key here.
				for (const [pattern, key] of [
					[/\bBudget\b/, 'budget'],
					[/\bUnits\b/, 'units'],
					[/\bChromium\b/, 'chromium'],
					[/\bHost path\b/, 'host'],
					[/\bHosted\b/, 'hosted'],
				])
					if (pattern.test(place)) keys.push(key);
				return [id.slice(5), keys.sort()];
			})
	);
	for (const { row, in: keys } of P6_M1_ROWS)
		assert.deepEqual(
			[...new Set(keys.map((key) => (key === 'hostUnits' ? 'units' : key)))].sort(),
			places.get(row),
			`P6-${row}`
		);
	// The places table names each step the check reads, as LOCATIONS spells it, and each job.
	for (const key of ['units', 'hostUnits', 'chromium', 'host', 'budget', 'hosted']) {
		assert.ok(spec.includes(`\`${LOCATIONS[key].step}\``), key);
		assert.ok(spec.includes(`\`${LOCATIONS[key].job}\``), key);
	}
});

test('P6-E8: a row with no passing title in its place fails, and a title elsewhere does not count', () => {
	const input = p6();
	input.log = without(input.log, 'P6-H8: a crash');
	assert.deepEqual(problemsOf(input), [
		'P6-H8: no passing title in Hosted ("Hosted development profile", step "Hosted criterion against the development profile")',
	]);
	// The log's stray `P6-E1:` titles, in the hosted step and in `loam-host`'s unit step's console output, are
	// not E1's units, and one half's titles never stand in for the other's.
	const e1 = p6();
	e1.log = without(e1.log, 'a non-https localhost origin');
	assert.deepEqual(problemsOf(e1), [
		'P6-E1: no passing title in Units, `loam-host` ("Hosted development profile", step "The hosted server\'s unit suites with coverage")',
	]);
	const e1Units = { ...p6(), minimums: { ...p6().minimums, E1: { units: 2, hostUnits: 1 } } };
	assert.deepEqual(problemsOf(e1Units), [
		`P6-E1: 1 passing titles in Units, fewer than the 2 ${P6_MINIMUMS_FILE} records`,
	]);
});

test('P6-E8: a count below its minimum fails, and so does a place with none recorded', () => {
	const input = p6();
	input.minimums.H6.hosted = 2;
	delete input.minimums.E7;
	assert.deepEqual(problemsOf(input), [
		`P6-E7: ${P6_MINIMUMS_FILE} records no minimum for Host path`,
		`P6-H6: 1 passing titles in Hosted, fewer than the 2 ${P6_MINIMUMS_FILE} records`,
	]);
	assert.ok(problemsOf({ ...p6(), minimums: {} }).length >= 15);
});

test("P6-E8: any P6 title not a plain pass fails, M1's or not, and a chain claims each row", () => {
	const input = p6();
	input.log += `${[
		hosted('P6-H9: the production profile^[[2m (retry x1)^[[22m'),
		line(
			LOCATIONS.hosted,
			' ^[[33m↓^[[39m test/hosted/relay.test.ts^[[2m > ^[[22mP6-H6: idle bindings'
		),
		line(
			LOCATIONS.hosted,
			' ^[[31m×^[[39m test/hosted/relay.test.ts^[[2m > ^[[22mP6-H6: P6-H7: the scan'
		),
	].join('\n')}\n`;
	assert.deepEqual(problemsOf(input), [
		'P6-H9 is marked retried in "Hosted development profile", step "Hosted criterion against the development profile": ✓ test/hosted/relay.test.ts > P6-H9: the production profile (retry x1)',
		'P6-H6 is marked skip in "Hosted development profile", step "Hosted criterion against the development profile": ↓ test/hosted/relay.test.ts > P6-H6: idle bindings',
		'P6-H6, P6-H7 is marked fail in "Hosted development profile", step "Hosted criterion against the development profile": × test/hosted/relay.test.ts > P6-H6: P6-H7: the scan',
	]);
	const chained = readTitles(p6().log, 'P6').find((title) =>
		title.text.includes('a request with no id')
	);
	assert.deepEqual(chained.rows, ['E5', 'H6']);
});

test('P6-E8: the hosted and host-path steps are read: missing or failed, each fails by name', () => {
	const input = p6();
	const hostedJob = job(input.loam, 'Hosted development profile');
	hostedJob.steps.find((step) => step.name === LOCATIONS.hosted.step).conclusion = 'failure';
	hostedJob.steps = hostedJob.steps.filter((step) => step.name !== LOCATIONS.host.step);
	const problems = problemsOf(input);
	assert.ok(
		problems.includes('Host path: job "Hosted development profile" has no step "AFD\'s host path"')
	);
	assert.ok(
		problems.includes(
			'Hosted: step "Hosted criterion against the development profile" is failure, not success'
		)
	);
});

test("P6-E8: P6-E9's budget is D115's: section 14's browser rows present and within their ceilings", () => {
	const input = p6();
	assert.deepEqual(readBudgetWithin(input.log, P6_BUDGET_ROWS).problems, []);
	const missing = { ...p6(), log: without(input.log, "The kernel's `late-hosted` chunk") };
	assert.deepEqual(problemsOf(missing), [
		'P6-E9: Bundle budget: no "The kernel\'s `late-hosted` chunk" row in the step\'s log',
	]);
	const over = {
		...p6(),
		log: input.log.replace(/6,412 {6}of 6,500 {6}99%/, '6,600      of 6,500      OVER'),
	};
	assert.deepEqual(problemsOf(over), [
		'P6-E9: Bundle budget: "The kernel\'s `late-hosted` chunk and its imports, minified" is 6600, over 6500',
	]);
	// `late` is its own row: `late-identity` or `late-hosted` never stands in for it.
	assert.deepEqual(problemsOf({ ...p6(), log: without(input.log, "The kernel's `late` chunk") }), [
		'P6-E9: Bundle budget: no "The kernel\'s `late` chunk" row in the step\'s log',
	]);
});

test('P6-E8: a run whose job list repeats a job is not the list, success or not', () => {
	const input = p6();
	input.ci.jobs.push({ ...input.ci.jobs.find((entry) => entry.name === 'TypeScript (Node 22.x)') });
	input.loam.jobs.push({ ...job(input.loam, 'Hosted development profile') });
	input.ci.jobs.push({ name: 'Pull request title', conclusion: 'skipped' });
	input.ci.jobs.push({ name: 'Pull request title', conclusion: 'skipped' });
	const problems = problemsOf(input);
	assert.ok(
		problems.includes(
			'ci.yml run 42700000002: job "TypeScript (Node 22.x)" appears more than once'
		),
		problems.join('\n')
	);
	assert.ok(
		problems.includes('ci.yml run 42700000002: job "Pull request title" appears more than once')
	);
	assert.ok(
		problems.some((problem) =>
			/job "Hosted development profile" appears more than once/.test(problem)
		)
	);
});

test("P6-E8: the M1 runs are held to condition 1 as phase 2's are", () => {
	const input = p6();
	input.ci.headSha = 'different';
	input.loam.event = 'push';
	input.loam.attempt = 2;
	const problems = problemsOf(input);
	assert.ok(problems.some((problem) => /different commits/.test(problem)));
	assert.ok(problems.some((problem) => /triggered by push/.test(problem)));
	assert.ok(problems.some((problem) => /attempt 2/.test(problem)));
	assert.ok(
		!problemsOf({ ...input, allowRerun: true }).some((problem) => /attempt 2/.test(problem))
	);
});

test('P6-E8: the committed M1 minimums name every row and place M1 reads, each at least 1', () => {
	const { m1, exit, ...others } = readMinimums(P6_MINIMUMS_FILE);
	assert.deepEqual(Object.keys(others), []);
	assert.ok(exit && typeof exit === 'object');
	assert.equal(minimumsArePlaceholders(P6_MINIMUMS_FILE, 'm1'), false);
	for (const { row, in: places } of P6_M1_ROWS)
		for (const key of places)
			if (LOCATIONS[key].evidence !== 'budget')
				assert.ok(m1[row]?.[key] >= 1, `P6-${row} ${key}: ${m1[row]?.[key]}`);
	assert.deepEqual(
		Object.keys(m1),
		P6_M1_ROWS.filter(({ in: places }) =>
			places.some((key) => LOCATIONS[key].evidence !== 'budget')
		).map(({ row }) => row)
	);
	// `--print-minimums` prints the observed counts in the file's own shape, under the milestone.
	assert.deepEqual(minimumsShape('6-m1', { E1: { units: 3 } }), { m1: { E1: { units: 3 } } });
	assert.deepEqual(minimumsShape(4, { E1: { units: 3 } }), { E1: { units: 3 } });
});

test('P6-E8: the arguments: `--phase 6 --milestone m1` takes 2 ids and `--phase 6` takes 3 ids, each flag at most once', () => {
	assert.deepEqual(parseArgs(['--phase', '6', '--milestone', 'm1', '1', '2', '--print-minimums']), {
		ids: ['1', '2'],
		phase: '6-m1',
		allowRerun: false,
		printMinimums: true,
	});
	assert.deepEqual(parseArgs(['--phase', '6', '1', '2', '3', '--allow-rerun']), {
		ids: ['1', '2', '3'],
		phase: 6,
		allowRerun: true,
		printMinimums: false,
	});
	for (const argv of [
		['1', '2', '--phase', '6'],
		['1', '2', '3', '4', '--phase', '6'],
		['1', '2', '--milestone', 'm1'],
		['1', '2', '--phase', '3', '--milestone', 'm1'],
		['1', '2', '--phase', '6', '--milestone', 'm2'],
		['1', '2', '--phase', '6', '--milestone'],
		['1', '2', '--phase', '6', '--milestone', 'm1', '--milestone', 'm1'],
		['1', '2', '3', '--phase', '6', '--milestone', 'm1'],
		// A flag's value is the argument after it in argv, never one another flag's removal left beside it.
		['1', '2', '--milestone', '--phase', '6', 'm1'],
		['1', '2', '--phase', '--milestone', 'm1', '6'],
		// Each boolean flag at most once too.
		['1', '2', '--allow-rerun', '--allow-rerun'],
		['1', '2', '--phase', '6', '--milestone', 'm1', '--print-minimums', '--print-minimums'],
	])
		assert.equal(parseArgs(argv), null, argv.join(' '));
});

// Phase 5's milestone A (`--phase 5 --milestone a`), over three runs on one commit: p6-loam-run.json, whose jobs
// and steps are today's loam.yml, with p5-loam-run-log.txt; ci-run.json; and p5-desktop-run.json with
// p5-desktop-run-log.txt, as `gh run view --log` prints a desktop run today: every line `UNKNOWN STEP`, placed by
// the steps' times, the escape character for colour. The logs hold one passing `P5-A` title or more in each place
// section 18 names, titles of other packages, rows and steps that count nowhere, and section 16's budget rows.
const p5 = () => ({
	loam: JSON.parse(fixture('p6-loam-run.json')),
	ci: JSON.parse(fixture('ci-run.json')),
	desktop: JSON.parse(fixture('p5-desktop-run.json')),
	log: fixture('p5-loam-run-log.txt'),
	desktopLog: fixture('p5-desktop-run-log.txt'),
	phase: '5-a',
	minimums: JSON.parse(fixture('p5-minimums.json')).minimums.a,
});
const SUITE = LOCATIONS.desktopLinux.step;
/** The desktop log's lines, each with its step as `resolveLogSteps` places it, so a test can find a step's lines. */
const desktopLines = (input) => resolveLogSteps(input.desktopLog, input.desktop).split('\n');
const inSuite = (entry, jobName) => entry.startsWith(`${jobName}\t${SUITE}\t`);
/**
 * The desktop log with a line added to a job's suite step, `UNKNOWN STEP` as the log prints it, in its place in
 * the log and at the step's start: the log is in time order, and a line out of it stays unplaced.
 */
const withSuiteLine = (input, jobName, text) => {
	const lines = input.desktopLog.split('\n');
	const at = desktopLines(input).findIndex((entry) => inSuite(entry, jobName));
	const stamp = lines[at].split('\t')[2].split(' ')[0];
	lines.splice(at + 1, 0, `${jobName}\tUNKNOWN STEP\t${stamp} ${text}`);
	return lines.join('\n');
};

test('Milestone A: all green passes, each row counted in its places, each in its own run', () => {
	const { problems, report, observed } = checkExit(p5());
	assert.deepEqual(problems, []);
	assert.match(
		report[3],
		/^loam-desktop\.yml run 42700000003, attempt 1 \(workflow_dispatch on main at 01234567\), https:\/\/github\.com\/lushly-dev\/afd\/actions\/runs\/42700000003: .*Desktop on Windows success$/
	);
	assert.deepEqual(report.slice(4), [
		'P5-A1: Kernel units 1; Chromium 1; Desktop on Linux 1; Desktop on Windows 1',
		'P5-A2: Chromium 1; Desktop on Linux 2; Desktop on Windows 2',
		'P5-A3: Desktop on Linux 2; Desktop on Windows 2',
		'P5-A4: Kernel units 2; Chromium 1',
		'P5-A5: Kernel units 1',
		'P5-A6: Kernel units 1; Desktop on Linux 1; Desktop on Windows 1',
		'P5-A7: Kernel units 1',
		'P5-A8: Chromium 1; Desktop on Linux 1; Desktop on Windows 1',
		'P5-A9: Desktop on Linux 2; Desktop on Windows 2',
		"Section 16's bundle rows: Bundle budget JavaScript, minified 345700 of 346000, JavaScript, gzip 102898 of 103600, The `copilot-panel` chunk 66021 of 72800, The copilot runtime for `anthropic` and `test`, gzip 95985 of 120000, The copilot runtime for the OpenAI kinds 95847 of 120000",
	]);
	assert.deepEqual(observed, p5().minimums);
	// A milestone of phase 6 still reads two runs: the desktop run is milestone A's alone.
	assert.ok(!checkExit(p6()).report.some((entry) => entry.startsWith('loam-desktop.yml')));
});

test("Milestone A: the committed minimums are a manual run's counts, one for each row's every place", () => {
	const { a, b, c, ...others } = readMinimums(P5_MINIMUMS_FILE);
	assert.deepEqual(Object.keys(others), []);
	assert.ok(b && typeof b === 'object');
	assert.ok(c && typeof c === 'object');
	assert.equal(minimumsArePlaceholders(P5_MINIMUMS_FILE, 'a'), false);
	assert.equal(minimumsArePlaceholders(P5_MINIMUMS_FILE, 'b'), false);
	for (const { row, in: places } of P5_A_ROWS)
		for (const key of places) assert.ok(a[row]?.[key] >= 1, `P5-${row} ${key}: ${a[row]?.[key]}`);
	assert.deepEqual(
		Object.keys(a),
		P5_A_ROWS.map(({ row }) => row)
	);
	assert.deepEqual(
		Object.fromEntries(Object.entries(a).map(([row, places]) => [row, Object.keys(places)])),
		Object.fromEntries(P5_A_ROWS.map(({ row, in: places }) => [row, places]))
	);
	// Every phase's file is a run's counts, and says so.
	for (const file of [
		MINIMUMS_FILE,
		P3_MINIMUMS_FILE,
		P4_MINIMUMS_FILE,
		P6_MINIMUMS_FILE,
		P5_MINIMUMS_FILE,
	])
		assert.equal(minimumsArePlaceholders(file), false, file);
	// A file may list the milestones still placeholders: one listed is, another set from its runs is not.
	const written = join(mkdtempSync(join(tmpdir(), 'loam-exit-p5-')), 'minimums.json');
	writeFileSync(written, JSON.stringify({ placeholder: ['b'], minimums: { a: {}, b: {} } }));
	// A minimums file is named from this folder, as the phases' entries name theirs, or absolute,
	// as `relative` gives for a file on another Windows drive (#2624).
	const listed = relative(import.meta.dirname, written);
	assert.equal(minimumsArePlaceholders(listed, 'b'), true);
	// Absolute as written, so every system checks the cross-drive case.
	assert.equal(minimumsArePlaceholders(written, 'b'), true);
	assert.equal(minimumsArePlaceholders(written, 'a'), false);
	assert.equal(minimumsArePlaceholders(listed, 'a'), false);
	assert.equal(minimumsArePlaceholders(listed), false);
	// A malformed field fails safe, whatever the milestone.
	for (const placeholder of ['a', { a: true }, [1]]) {
		writeFileSync(written, JSON.stringify({ placeholder, minimums: { a: {} } }));
		assert.equal(minimumsArePlaceholders(listed, 'a'), true, JSON.stringify(placeholder));
	}
	rmSync(dirname(written), { recursive: true, force: true });
	// `--print-minimums` prints the observed counts in the file's own shape, under the milestone.
	assert.deepEqual(minimumsShape('5-a', { A1: { kernelUnits: 3 } }), {
		a: { A1: { kernelUnits: 3 } },
	});
});

test('Milestone A: a minimums file holding placeholders fails the check, named, end to end (#2658)', () => {
	const dir = mkdtempSync(join(tmpdir(), 'loam-exit-p5-'));
	const written = join(dir, 'minimums.json');
	try {
		const { minimums, ...input } = p5();
		// The fixture's counts, so only the placeholder can fail the run: listed, the milestone's key fails it.
		writeFileSync(written, JSON.stringify({ placeholder: ['a'], minimums: { a: minimums } }));
		const problem = `${written} holds placeholder counts, not a manual run's: set them from the runs' --print-minimums`;
		assert.deepEqual(checkExit({ ...input, minimumsFiles: { '5-a': written } }).problems, [
			problem,
		]);
		// `true` fails it too; another milestone's key, or none, does not.
		writeFileSync(written, JSON.stringify({ placeholder: true, minimums: { a: minimums } }));
		assert.deepEqual(checkExit({ ...input, minimumsFiles: { '5-a': written } }).problems, [
			problem,
		]);
		writeFileSync(written, JSON.stringify({ placeholder: ['b'], minimums: { a: minimums } }));
		assert.deepEqual(checkExit({ ...input, minimumsFiles: { '5-a': written } }).problems, []);
		// The file's counts are read in the committed file's place, and a shortfall names that file.
		writeFileSync(
			written,
			JSON.stringify({ minimums: { a: { ...minimums, A5: { kernelUnits: 9 } } } })
		);
		assert.deepEqual(checkExit({ ...input, minimumsFiles: { '5-a': written } }).problems, [
			`P5-A5: 1 passing titles in Kernel units, fewer than the 9 ${written} records`,
		]);
		// Minimums given outright win over the file, as they win over the committed one.
		writeFileSync(written, JSON.stringify({ placeholder: true, minimums: { a: {} } }));
		assert.deepEqual(
			checkExit({ ...input, minimums, minimumsFiles: { '5-a': written } }).problems,
			[]
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test('Milestone A: the arguments are three run ids with `--phase 5 --milestone a`, each flag at most once', () => {
	assert.deepEqual(
		parseArgs(['--phase', '5', '--milestone', 'a', '1', '2', '3', '--allow-rerun']),
		{
			ids: ['1', '2', '3'],
			phase: '5-a',
			allowRerun: true,
			printMinimums: false,
		}
	);
	for (const argv of [
		// The third run is required, and no fourth is taken.
		['1', '2', '--phase', '5', '--milestone', 'a'],
		['1', '2', '3', '4', '--phase', '5', '--milestone', 'a'],
		['1', '2', 'x', '--phase', '5', '--milestone', 'a'],
		// Phase 5 only by a milestone, and only its own (milestone b requires 4 ids, not 3).
		['1', '2', '3', '--phase', '5'],
		['1', '2', '3', '--phase', '5', '--milestone', 'm1'],
		['1', '2', '3', '--phase', '5', '--milestone', 'b'],
		['1', '2', '3', '4', '--phase', '5', '--milestone', 'c'],
		['1', '2', '--phase', '6', '--milestone', 'a'],
		['1', '2', '3', '--milestone', 'a'],
		['1', '2', '3', '--phase', '5', '--milestone', 'a', '--milestone', 'a'],
	])
		assert.equal(parseArgs(argv), null, argv.join(' '));
	// Phase 2's, 3's, 4's and 6-m1's arguments are as they were: two ids.
	assert.equal(parseArgs(['1', '2']).phase, 2);
	assert.equal(parseArgs(['1', '2', '3']), null);
	assert.throws(() => checkExit({ ...p5(), phase: 9 }), /no rows for phase 9/);
});

test('Milestone A: a missing third run fails, and so does a desktop run of another commit', () => {
	const { desktop: _, ...missing } = p5();
	const problems = problemsOf(missing);
	assert.equal(
		problems[0],
		'phase 5-a reads three runs: no loam-desktop.yml run and log were given, the third id'
	);
	// With no desktop run, no desktop place has a title, so each row there fails too.
	assert.ok(
		problems.includes(
			'P5-A9: no passing title in Desktop on Linux ("Desktop on Linux", step "Desktop suite under tauri-driver")'
		)
	);
	const { desktopLog: __, ...noLog } = p5();
	assert.equal(problemsOf(noLog)[0], problems[0]);

	const commit = p5();
	commit.desktop.headSha = 'f'.repeat(40);
	assert.deepEqual(problemsOf(commit), [
		`the runs are of different commits: loam.yml ${'0123456789abcdef'.repeat(2)}01234567, loam-desktop.yml ${'f'.repeat(40)}`,
	]);
});

test('Milestone A: the desktop run is held to condition 1, every job its workflow has, macOS included', () => {
	const missing = p5();
	missing.desktop.jobs = missing.desktop.jobs.filter(
		(entry) => entry.name !== 'Desktop on Windows'
	);
	const problems = problemsOf(missing);
	assert.equal(
		problems[0],
		'loam-desktop.yml run 42700000003: job "Desktop on Windows" is missing'
	);
	assert.ok(
		problems.includes(
			'P5-A3: no passing title in Desktop on Windows ("Desktop on Windows", step "Desktop suite under tauri-driver")'
		)
	);
	// A missing job is no silent suite: the launcher is not blamed for it.
	assert.ok(!problems.some((entry) => /printed no Vitest result line/.test(entry)));

	const macos = p5();
	job(macos.desktop, 'Desktop on macOS').conclusion = 'failure';
	assert.deepEqual(problemsOf(macos), [
		'loam-desktop.yml run 42700000003: job "Desktop on macOS" is failure, not success',
	]);

	const scheduled = p5();
	scheduled.desktop.event = 'schedule';
	scheduled.desktop.attempt = 2;
	scheduled.desktop.workflowName = 'Loam';
	assert.deepEqual(problemsOf(scheduled), [
		'loam-desktop.yml run 42700000003 is a run of "Loam", not "Loam desktop"',
		'loam-desktop.yml run 42700000003 was triggered by schedule, not workflow_dispatch, so its gates were not all open',
		"loam-desktop.yml run 42700000003 is attempt 2: a re-run can hide its first attempt's failure; pass --allow-rerun to accept it",
	]);
	assert.equal(problemsOf({ ...scheduled, allowRerun: true }).length, 2);

	const step = p5();
	job(step.desktop, 'Desktop on Linux').steps.find((entry) => entry.name === SUITE).conclusion =
		'failure';
	assert.ok(
		problemsOf(step).includes(
			'Desktop on Linux: step "Desktop suite under tauri-driver" is failure, not success'
		)
	);
	assert.ok(!problemsOf(step).some((entry) => /printed no Vitest result line/.test(entry)));
});

test('Milestone A: a count below its minimum fails, and so does a place with none recorded', () => {
	const input = p5();
	input.minimums.A9.desktopLinux = 3;
	delete input.minimums.A5;
	assert.deepEqual(problemsOf(input), [
		`P5-A5: ${P5_MINIMUMS_FILE} records no minimum for Kernel units`,
		`P5-A9: 2 passing titles in Desktop on Linux, fewer than the 3 ${P5_MINIMUMS_FILE} records`,
	]);
});

test('Milestone A: any P5 title not a plain pass fails, in either log, a row of A or not', () => {
	const input = p5();
	input.desktopLog = withSuiteLine(
		input,
		'Desktop on Windows',
		` ${E}[33m↓${E}[39m test/models.test.ts${E}[2m > ${E}[22mP5-A3: model_cancel drops the request`
	);
	input.desktopLog = withSuiteLine(
		input,
		'Desktop on Linux',
		' ✗ test/mail.test.ts > P5-A9: a new mark 3ms'
	);
	input.desktopLog = withSuiteLine(
		input,
		'Desktop on Linux',
		' ✓ test/mail.test.ts > P5-A9: passes on a retry 3ms (retry x1)'
	);
	input.log += `${line(LOCATIONS.chromium, `   ${E}[31m×${E}[39m test/browser/bus.test.ts > P5-B2 (T30): event-list tails 12ms`)}\n`;
	const problems = problemsOf(input);
	assert.ok(
		problems.some((entry) => entry.startsWith('P5-A9 is marked retried in "Desktop on Linux"')),
		problems.join('\n')
	);
	assert.deepEqual(
		problems.filter((entry) => !entry.includes('retried')),
		[
			'P5-B2 is marked fail in "Build, unit and Chromium", step "Chromium suite against the built shell (phase 0\'s E1 to E10, phase 1\'s so far, A1 to A3; the walk is its own job)": × test/browser/bus.test.ts > P5-B2 (T30): event-list tails 12ms',
			// The desktop log's, in its order: the Linux job's lines come before the Windows job's.
			'P5-A9 is marked unknown mark "✗" in "Desktop on Linux", step "Desktop suite under tauri-driver": ✗ test/mail.test.ts > P5-A9: a new mark 3ms',
			'P5-A3 is marked skip in "Desktop on Windows", step "Desktop suite under tauri-driver": ↓ test/models.test.ts > P5-A3: model_cancel drops the request',
		]
	);
});

test('Milestone A: a Windows suite that printed no Vitest result line fails by itself, naming the launcher', () => {
	const input = p5();
	// The step ran and passed, but its log holds only the launcher's own lines and a console line.
	const lines = desktopLines(input);
	input.desktopLog = lines
		.filter((entry) => !(inSuite(entry, 'Desktop on Windows') && /[✓×↓]/.test(entry)))
		.join('\n');
	const problems = problemsOf(input);
	assert.match(
		problems[0],
		/^Desktop on Windows: step "Desktop suite under tauri-driver" of loam-desktop\.yml's "Desktop on Windows" printed no Vitest result line; the step runs `test:desktop` through its medium-integrity launcher \(CreateProcessAsUserW/
	);
	assert.ok(!problems.some((entry) => entry.startsWith('Desktop on Linux:')));
	assert.deepEqual(
		problems.slice(1),
		['A1', 'A2', 'A3', 'A6', 'A8', 'A9'].map(
			(row) =>
				`P5-${row}: no passing title in Desktop on Windows ("Desktop on Windows", step "Desktop suite under tauri-driver")`
		)
	);
	// A suite that printed results, none of a row's, fails by the row alone: the output reached the log.
	const other = p5();
	other.desktopLog = desktopLines(other)
		.filter((entry) => !(inSuite(entry, 'Desktop on Windows') && /P5-A/.test(entry)))
		.join('\n');
	assert.ok(!problemsOf(other).some((entry) => /printed no Vitest result line/.test(entry)));
});

test('Milestone A: a title counts only in its own run, job and step, and Kernel units only in the kernel', () => {
	// A desktop title copied into the Loam log, under the desktop job's own name, is not the desktop run's.
	const crossed = p5();
	crossed.desktopLog = desktopLines(crossed)
		.filter((entry) => !(inSuite(entry, 'Desktop on Linux') && entry.includes('P5-A9')))
		.join('\n');
	crossed.log += `${desktopLines(p5())
		.filter((entry) => inSuite(entry, 'Desktop on Linux') && entry.includes('P5-A9'))
		.join('\n')}\n`;
	assert.deepEqual(problemsOf(crossed), [
		'P5-A9: no passing title in Desktop on Linux ("Desktop on Linux", step "Desktop suite under tauri-driver")',
	]);
	// Nor does Windows' count for Linux: each is a place of its own.
	const windows = p5();
	windows.desktopLog = desktopLines(windows)
		.map((entry) =>
			inSuite(entry, 'Desktop on Linux') && entry.includes('P5-A9')
				? entry.replace('Desktop on Linux\t', 'Desktop on Windows\t')
				: entry
		)
		.join('\n');
	assert.deepEqual(problemsOf(windows), [
		'P5-A9: no passing title in Desktop on Linux ("Desktop on Linux", step "Desktop suite under tauri-driver")',
	]);
	// The copilot package's P5-A4 title stays in the unit step, but it is not the kernel's.
	const kernel = p5();
	kernel.log = without(kernel.log, 'src/copilot/taint.test.ts');
	assert.deepEqual(problemsOf(kernel), [
		'P5-A4: no passing title in Kernel units ("Build, unit and Chromium", step "Unit suites with coverage")',
	]);
	assert.ok(
		kernel.log.includes('endpoints/loam/packages/copilot test: ^[[32m✓^[[39m src/runtime.test.ts')
	);
	// P5-A2's unit titles, the CLI's and the hosted job's `host.test.ts`, are read but counted in no place.
	const units = readTitles(p5().log, 'P5').filter((title) => title.rows.includes('A2'));
	assert.deepEqual(
		units.map((title) => title.step),
		[LOCATIONS.units.step, LOCATIONS.chromium.step, LOCATIONS.hostUnits.step]
	);
});

test('Milestone A: a title with a note before its colon claims its row, and a mention mid-title claims none', () => {
	const titles = readTitles(
		fixture('p5-desktop-run-log.txt').replaceAll('UNKNOWN STEP', SUITE),
		'P5'
	);
	assert.deepEqual(titles.find((title) => title.text.includes('a forged Origin')).rows, ['A2']);
	assert.deepEqual(
		readTitles(unit('✓ src/a.test.ts > P5-A2 (D153): P5-A3 (S2): a chain of notes 1ms'), 'P5')[0]
			.rows,
		['A2', 'A3']
	);
	assert.deepEqual(
		readTitles(unit('✓ src/a.test.ts > the agent port (3.2, P5-A2) > a mention 1ms'), 'P5'),
		[]
	);
	// Console output that names a row is no result, in either log.
	assert.ok(!titles.some((title) => /S1: \{/.test(title.text)));
	// Phase 5's titles leave phase 6's reading as it was.
	assert.deepEqual(readTitles(fixture('p5-loam-run-log.txt'), 'P6'), []);
});

test("Milestone A: section 16's budget is read under D115, though no row's place names it", () => {
	const input = p5();
	assert.deepEqual(readBudgetWithin(input.log, P5_BUDGET_ROWS).problems, []);
	assert.deepEqual(problemsOf({ ...p5(), log: without(input.log, 'The `copilot-panel` chunk') }), [
		'Section 16\'s bundle rows: Bundle budget: no "The `copilot-panel` chunk" row in the step\'s log',
	]);
	const over = {
		...p5(),
		log: input.log.replace(/95,847 {5}of 120,000 {4}80%/, '120,847    of 120,000    OVER'),
	};
	assert.deepEqual(problemsOf(over), [
		'Section 16\'s bundle rows: Bundle budget: "The copilot runtime for the OpenAI kinds, gzip" is 120847, over 120000',
	]);
	const step = p5();
	step.loam.jobs
		.find((entry) => entry.name === LOCATIONS.budget.job)
		.steps.find((entry) => entry.name === 'Bundle budget').conclusion = 'skipped';
	assert.ok(
		problemsOf(step).includes('Bundle budget: step "Bundle budget" is skipped, not success')
	);
});

test("Milestone A: the row table is section 18's Place column, and the Place column its Where", () => {
	const spec = readFileSync(join(root, 'endpoints/loam/docs/phases/5-copilot/spec.md'), 'utf8');
	const rows = spec
		.split('\n')
		.filter((entry) => /^\| P5-A\d+ \|/.test(entry))
		.map((entry) => entry.split(' | '));
	assert.equal(rows.length, 9);
	const keyOf = {
		'Kernel units': 'kernelUnits',
		Chromium: 'chromium',
		'Desktop on Linux': 'desktopLinux',
		'Desktop on Windows': 'desktopWindows',
	};
	const placed = rows.map(([id, , , place]) => [
		id.slice(5),
		place
			.split('; ')
			.map((name) => keyOf[name.replace(/ \(.*\)$/, '')])
			.sort(),
	]);
	assert.ok(
		placed.every(([, keys]) => keys.every(Boolean)),
		JSON.stringify(placed)
	);
	assert.deepEqual(
		P5_A_ROWS.map(({ row, in: places }) => [row, [...places].sort()]),
		placed
	);
	// The Where prose read on its own gives the same places.
	const fromWhere = rows.map(([id, , where]) => {
		const keys = new Set();
		if (/Kernel units/.test(where)) keys.add('kernelUnits');
		if (/\bChromium\b/.test(where)) keys.add('chromium');
		if (/desktop suite|^Desktop$/.test(where)) keys.add('desktopLinux').add('desktopWindows');
		if (/WebKitGTK/.test(where)) keys.add('desktopLinux');
		if (/WebView2/.test(where)) keys.add('desktopWindows');
		return [id.slice(5), [...keys].sort()];
	});
	assert.deepEqual(fromWhere, placed);
	// The desktop suite leaves A9's file out on no platform that runs it.
	const config = readFileSync(
		join(root, 'endpoints/loam/packages/desktop/vitest.desktop.config.ts'),
		'utf8'
	);
	assert.doesNotMatch(config, /mail\.test|process\.platform/);
	assert.match(
		readFileSync(join(root, 'endpoints/loam/packages/desktop/test/mail.test.ts'), 'utf8'),
		/describe\('P5-A9: /
	);
	// The places table names each step and job the check reads, as LOCATIONS spells them.
	for (const key of ['kernelUnits', 'chromium', 'desktopLinux', 'desktopWindows', 'budget']) {
		assert.ok(spec.includes(`\`${LOCATIONS[key].step}\``), key);
		assert.ok(spec.includes(`\`${LOCATIONS[key].job}\``), key);
	}
	assert.ok(spec.includes('`endpoints/loam/packages/kernel` package'));
	assert.ok(
		LOCATIONS.kernelUnits.within.test('endpoints/loam/packages/kernel test: ✓ src/a.test.ts > x')
	);
	assert.ok(
		!LOCATIONS.kernelUnits.within.test('endpoints/loam/packages/kernel-x test: ✓ src/a.test.ts > x')
	);
	// And the milestone's line: the check gains `--phase 5 --milestone a`, with phase 6's shape of file.
	assert.match(spec, /`scripts\/loam-exit-check\.mjs` gains `--phase 5 --milestone a\|b\|c`/);
});

// Phase 5's milestone B (`--phase 5 --milestone b`), over four runs on one commit: loam, ci, desktop, and plugins.
const HEALTH_JOB = LOCATIONS.healthPlugin.job;
const HEALTH_STEP = LOCATIONS.healthPlugin.step;
const HEALTH_BROWSER_STEP = LOCATIONS.healthPluginBrowser.step;
const pkgUnit = (pkg, text) =>
	line(LOCATIONS.units, `endpoints/loam/packages/${pkg} test: ${text}`);
const p5bPluginsRun = () => ({
	databaseId: 42700000004,
	repository: 'lushly-dev/afd',
	path: '.github/workflows/loam-plugins.yml',
	workflowName: 'Loam plugins',
	event: 'workflow_dispatch',
	headBranch: 'main',
	headSha: '0123456789abcdef0123456789abcdef01234567',
	status: 'completed',
	conclusion: 'success',
	attempt: 1,
	url: 'https://github.com/lushly-dev/afd/actions/runs/42700000004',
	jobs: WORKFLOWS.plugins.jobs.map((name) => ({
		name,
		status: 'completed',
		conclusion: 'success',
		steps:
			name === HEALTH_JOB
				? [
						{ name: 'Typecheck', conclusion: 'success' },
						{ name: HEALTH_STEP, conclusion: 'success' },
						{ name: HEALTH_BROWSER_STEP, conclusion: 'success' },
						{ name: 'Pack app', conclusion: 'success' },
					]
				: [{ name: 'Run', conclusion: 'success' }],
	})),
});
const p5bMinimums = () =>
	Object.fromEntries(
		P5_B_ROWS.map(({ row, in: places }) => [
			row,
			Object.fromEntries(places.map((place) => [place, 1])),
		])
	);
const p5b = () => {
	const base = p5();
	const loamLines = [
		pkgUnit('kernel', '✓ src/apps/app-calls.test.ts > P5-B1: runs granted calls 2ms'),
		pkgUnit('manifest', '✓ src/version-three.test.ts > P5-B1: reads expose.apps 1ms'),
		pkgUnit('kernel', '✓ src/late/events.test.ts > P5-B2: projects events 2ms'),
		line(LOCATIONS.chromium, '   ✓ test/browser/apps/bus.test.ts > P5-B2: wakes surfaces 5ms'),
		pkgUnit('kernel', '✓ src/late/shell-open.test.ts > P5-B3: opens targets 2ms'),
		line(
			LOCATIONS.chromium,
			'   ✓ test/browser/apps/mounted-view.test.ts > P5-B3: mounted view slot 5ms'
		),
		pkgUnit('kernel', '✓ src/scenarios.test.ts > P5-B4: passes app-call-needs-grant 5ms'),
		line(
			LOCATIONS.chromium,
			'   ✓ test/browser/scenarios.test.ts > P5-B4: passes bus scenario 5ms'
		),
		pkgUnit('kernel', '✓ src/copilot/delegations.test.ts > P5-B5 (T39): specialist budgets 3ms'),
		pkgUnit('manifest', '✓ src/version-four.test.ts > P5-B5: validates agents[] 1ms'),
		line(
			LOCATIONS.chromium,
			'   ✓ test/browser/copilot-cards.test.ts > P5-B5: confirmation groups 5ms'
		),
		pkgUnit('kernel', '✓ src/copilot/delegations.test.ts > P5-B6: provider swap 3ms'),
		line(
			LOCATIONS.chromium,
			'   ✓ test/browser/copilot.test.ts > P5-B6: provider swap in Chromium 5ms'
		),
		pkgUnit('cli', '✓ src/pack-check.test.ts > P5-B7: loam pack check CLI > validates pack 2ms'),
		pkgUnit('manifest', '✓ src/read-pack.test.ts > P5-B7: deployment.v5.json 2ms'),
		pkgUnit('kernel', '✓ src/late/packs.test.ts > P5-B7 (T42): Agent packs in the kernel 3ms'),
		pkgUnit('console', '✓ src/capabilities.test.ts > P5-B8: capabilities and views 2ms'),
		pkgUnit('kernel', '✓ src/apps/plain-mcp.test.ts > P5-B8 (T43): plain-MCP discovery 2ms'),
		line(
			LOCATIONS.chromium,
			'   ✓ test/browser/apps/console-violet.test.ts > P5-B8: stock Violet 5ms'
		),
		pkgUnit('kernel', '✓ src/late/runs.test.ts > P5-B10: run-list and run-share 2ms'),
		line(LOCATIONS.chromium, '   ✓ test/browser/runs.test.ts > P5-B10: runs in Chromium 5ms'),
	].join('\n');
	let desktopLog = withSuiteLine(
		base,
		'Desktop on Linux',
		` ${E}[32m✓${E}[39m test/violet-stdio.test.ts > P5-B8: stock Violet over desktop stdio transport 10ms`
	);
	desktopLog = withSuiteLine(
		{ ...base, desktopLog },
		'Desktop on Windows',
		` ${E}[32m✓${E}[39m test/violet-stdio.test.ts > P5-B8: stock Violet over desktop stdio transport 10ms`
	);
	const pluginsLog = [
		line(
			LOCATIONS.healthPlugin,
			` ${E}[32m✓${E}[39m test/parity.test.ts > P5-B9: Health report-1.3 contract parity > matches schema 4ms`
		),
		line(
			LOCATIONS.healthPluginBrowser,
			` ${E}[32m✓${E}[39m test/browser/accessibility.test.ts > P5-B9: health-dashboard-main browser accessibility and AFD command wiring > passes axe with zero violations when empty in light theme 45ms`
		),
	].join('\n');
	return {
		loam: base.loam,
		ci: base.ci,
		desktop: base.desktop,
		plugins: p5bPluginsRun(),
		log: `${base.log}\n${loamLines}\n`,
		desktopLog,
		pluginsLog,
		phase: '5-b',
		minimums: p5bMinimums(),
	};
};

test('Milestone B: all green passes across all four runs, counting P5-B1 to P5-B10 in every place', () => {
	const { problems, report, observed } = checkExit(p5b());
	assert.deepEqual(problems, []);
	assert.match(
		report[4],
		/^loam-plugins\.yml run 42700000004, attempt 1 \(workflow_dispatch on main at 01234567\), https:\/\/github\.com\/lushly-dev\/afd\/actions\/runs\/42700000004: .*Health native app \(build, parity, axe, pack\) success$/
	);
	assert.deepEqual(report.slice(5), [
		'P5-B1: Kernel units 1; Manifest units 1',
		'P5-B2: Kernel units 1; Chromium 1',
		'P5-B3: Kernel units 1; Chromium 1',
		'P5-B4: Kernel units 1; Chromium 1',
		'P5-B5: Kernel units 1; Manifest units 1; Chromium 1',
		'P5-B6: Kernel units 1; Chromium 1',
		'P5-B7: CLI units 1; Manifest units 1; Kernel units 1',
		'P5-B8: Console units 1; Kernel units 1; Chromium 1; Desktop on Linux 1; Desktop on Windows 1',
		'P5-B9: Health plugin units 1; Health plugin browser 1',
		'P5-B10: Kernel units 1; Chromium 1',
		"Section 16's bundle rows: Bundle budget JavaScript, minified 345700 of 346000, JavaScript, gzip 102898 of 103600, The `copilot-panel` chunk 66021 of 72800, The copilot runtime for `anthropic` and `test`, gzip 95985 of 120000, The copilot runtime for the OpenAI kinds 95847 of 120000",
	]);
	assert.deepEqual(observed, p5b().minimums);
	// Milestone A still reads three runs and never emits loam-plugins.yml.
	assert.ok(!checkExit(p5()).report.some((entry) => entry.startsWith('loam-plugins.yml')));
});

test('Milestone B: the arguments are four run ids with `--phase 5 --milestone b`, preserving milestone a at three', () => {
	assert.deepEqual(
		parseArgs(['--phase', '5', '--milestone', 'b', '1', '2', '3', '4', '--print-minimums']),
		{
			ids: ['1', '2', '3', '4'],
			phase: '5-b',
			allowRerun: false,
			printMinimums: true,
		}
	);
	assert.deepEqual(
		parseArgs(['1', '2', '3', '4', '--phase', '5', '--milestone', 'b', '--allow-rerun']),
		{
			ids: ['1', '2', '3', '4'],
			phase: '5-b',
			allowRerun: true,
			printMinimums: false,
		}
	);
	for (const argv of [
		['1', '2', '--phase', '5', '--milestone', 'b'],
		['1', '2', '3', '--phase', '5', '--milestone', 'b'],
		['1', '2', '3', '4', '5', '--phase', '5', '--milestone', 'b'],
		['1', '2', '3', 'x', '--phase', '5', '--milestone', 'b'],
		['1', '2', '3', '4', '--phase', '5', '--milestone', 'b', '--milestone', 'b'],
		['1', '2', '3', '4', '--phase', '6', '--milestone', 'b'],
		// Milestone A remains 3 ids, never 4.
		['1', '2', '3', '4', '--phase', '5', '--milestone', 'a'],
	])
		assert.equal(parseArgs(argv), null, argv.join(' '));
	assert.deepEqual(parseArgs(['1', '2', '3', '--phase', '5', '--milestone', 'a']), {
		ids: ['1', '2', '3'],
		phase: '5-a',
		allowRerun: false,
		printMinimums: false,
	});
});

test('Milestone B: the plugins run is held to condition 1, commit match, queue alias, and Health step', () => {
	// Missing 4th run or log fails closed.
	const { plugins: _, ...noPlugins } = p5b();
	assert.equal(
		problemsOf(noPlugins)[0],
		'phase 5-b reads four runs: no loam-plugins.yml run and log were given, the fourth id'
	);
	const { pluginsLog: __, ...noPluginsLog } = p5b();
	assert.equal(problemsOf(noPluginsLog)[0], problemsOf(noPlugins)[0]);

	// Missing 3rd run (desktop) on 5-b names four runs too.
	const { desktop: ___, ...noDesktop } = p5b();
	assert.equal(
		problemsOf(noDesktop)[0],
		'phase 5-b reads four runs: no loam-desktop.yml run and log were given, the third id'
	);

	// Commit mismatch fails.
	const mismatch = p5b();
	mismatch.plugins.headSha = 'f'.repeat(40);
	assert.deepEqual(problemsOf(mismatch), [
		`the runs are of different commits: loam.yml ${'0123456789abcdef'.repeat(2)}01234567, loam-plugins.yml ${'f'.repeat(40)}`,
	]);

	// Missing or failed job in loam-plugins.yml fails.
	const missingJob = p5b();
	missingJob.plugins.jobs = missingJob.plugins.jobs.filter(
		(entry) => entry.name !== 'Violet plugin (scenarios, Specimen, pack)'
	);
	assert.deepEqual(problemsOf(missingJob), [
		'loam-plugins.yml run 42700000004: job "Violet plugin (scenarios, Specimen, pack)" is missing',
	]);

	const failedJob = p5b();
	job(failedJob.plugins, 'Mail engine (fmt, clippy, test)').conclusion = 'failure';
	assert.deepEqual(problemsOf(failedJob), [
		'loam-plugins.yml run 42700000004: job "Mail engine (fmt, clippy, test)" is failure, not success',
	]);

	// Reusable queue alias is accepted.
	const aliased = p5b();
	aliased.plugins.jobs[0].name = 'Merge queue paths / Merge queue paths';
	assert.deepEqual(problemsOf(aliased), []);

	// Missing or failed Health unit or browser accessibility steps fail.
	const badStep = p5b();
	job(badStep.plugins, HEALTH_JOB).steps.find((entry) => entry.name === HEALTH_STEP).conclusion =
		'skipped';
	assert.deepEqual(problemsOf(badStep), [
		`Health plugin units: step "${HEALTH_STEP}" is skipped, not success`,
	]);

	const skippedBrowserStep = p5b();
	job(skippedBrowserStep.plugins, HEALTH_JOB).steps.find(
		(entry) => entry.name === HEALTH_BROWSER_STEP
	).conclusion = 'skipped';
	assert.deepEqual(problemsOf(skippedBrowserStep), [
		`Health plugin browser: step "${HEALTH_BROWSER_STEP}" is skipped, not success`,
	]);

	const failedBrowserStep = p5b();
	job(failedBrowserStep.plugins, HEALTH_JOB).steps.find(
		(entry) => entry.name === HEALTH_BROWSER_STEP
	).conclusion = 'failure';
	assert.deepEqual(problemsOf(failedBrowserStep), [
		`Health plugin browser: step "${HEALTH_BROWSER_STEP}" is failure, not success`,
	]);
});

test('Milestone B: per-package unit places and plugins run isolate titles, Health browser axe fails closed, and condition 3 checks pluginsLog while excluding P5-B-opt', () => {
	// Moving a manifest title to kernel does not count for manifestUnits.
	const wrongPkg = p5b();
	wrongPkg.log = wrongPkg.log.replace(
		'endpoints/loam/packages/manifest test: ✓ src/version-three.test.ts',
		'endpoints/loam/packages/kernel test: ✓ src/version-three.test.ts'
	);
	assert.deepEqual(problemsOf(wrongPkg), [
		'P5-B1: no passing title in Manifest units ("Build, unit and Chromium", step "Unit suites with coverage")',
	]);

	// Moving a P5-B9 unit title from pluginsLog into loam log does not count for healthPlugin.
	const wrongRun = p5b();
	const [unitLine, browserLine] = wrongRun.pluginsLog.split('\n');
	wrongRun.log += `${unitLine}\n`;
	wrongRun.pluginsLog = browserLine;
	assert.deepEqual(problemsOf(wrongRun), [
		`P5-B9: no passing title in Health plugin units ("${HEALTH_JOB}", step "${HEALTH_STEP}")`,
	]);

	// Dropping Health browser axe output altogether triggers both the silent-step check and missing P5-B9 browser title.
	const silentBrowser = p5b();
	silentBrowser.pluginsLog = unitLine;
	assert.deepEqual(problemsOf(silentBrowser), [
		`Health plugin browser: step "${HEALTH_BROWSER_STEP}" of loam-plugins.yml's "${HEALTH_JOB}" printed no Vitest result line; ${LOCATIONS.healthPluginBrowser.silent}`,
		`P5-B9: no passing title in Health plugin browser ("${HEALTH_JOB}", step "${HEALTH_BROWSER_STEP}")`,
	]);

	// Moving P5-B9 browser axe titles to the unit step (while leaving another Vitest result line in the browser step)
	// fails P5-B9 in Health plugin browser without firing the silent-step error.
	const movedBrowser = p5b();
	movedBrowser.pluginsLog = [
		unitLine,
		browserLine.replace(`\t${HEALTH_BROWSER_STEP}\t`, `\t${HEALTH_STEP}\t`),
		line(LOCATIONS.healthPluginBrowser, ' ✓ test/browser/smoke.test.ts > harness boots 10ms'),
	].join('\n');
	assert.deepEqual(problemsOf(movedBrowser), [
		`P5-B9: no passing title in Health plugin browser ("${HEALTH_JOB}", step "${HEALTH_BROWSER_STEP}")`,
	]);

	// A failed or skipped P5 title in pluginsLog fails condition 3 (in either Health step).
	const badPluginTitle = p5b();
	badPluginTitle.pluginsLog += `\n${line(LOCATIONS.healthPlugin, ' ↓ test/app.test.ts > P5-B9: skipped health test')}`;
	badPluginTitle.pluginsLog += `\n${line(LOCATIONS.healthPluginBrowser, ' × test/browser/accessibility.test.ts > P5-B9: axe dark theme 20ms')}`;
	assert.deepEqual(problemsOf(badPluginTitle), [
		`P5-B9 is marked skip in "${HEALTH_JOB}", step "${HEALTH_STEP}": ↓ test/app.test.ts > P5-B9: skipped health test`,
		`P5-B9 is marked fail in "${HEALTH_JOB}", step "${HEALTH_BROWSER_STEP}": × test/browser/accessibility.test.ts > P5-B9: axe dark theme 20ms`,
	]);

	// P5-B-opt is excluded per D149: not in P5_B_ROWS, and even a skipped P5-B-opt title is ignored by condition 3.
	assert.ok(!P5_B_ROWS.some(({ row }) => /opt/i.test(row)));
	const withOpt = p5b();
	withOpt.log += `${line(LOCATIONS.chromium, '   ↓ test/browser/webmcp.test.ts > P5-B-opt: optional WebMCP projection')}\n`;
	assert.deepEqual(problemsOf(withOpt), []);
});

test('Milestone B: committed minimums hold manual run counts, placeholder files fail 5-b end-to-end, and P5_B_ROWS matches spec Section 18 Place column', () => {
	const { b } = readMinimums(P5_MINIMUMS_FILE);
	assert.equal(minimumsArePlaceholders(P5_MINIMUMS_FILE, 'b'), false);
	assert.equal(minimumsArePlaceholders(P5_MINIMUMS_FILE, 'a'), false);
	assert.deepEqual(
		Object.keys(b),
		P5_B_ROWS.map(({ row }) => row)
	);
	assert.deepEqual(
		Object.fromEntries(Object.entries(b).map(([row, places]) => [row, Object.keys(places)])),
		Object.fromEntries(P5_B_ROWS.map(({ row, in: places }) => [row, places]))
	);
	for (const { row, in: places } of P5_B_ROWS)
		for (const key of places) assert.ok(b[row]?.[key] >= 1, `P5-${row} ${key}: ${b[row]?.[key]}`);
	assert.deepEqual(minimumsShape('5-b', { B9: { healthPlugin: 10, healthPluginBrowser: 7 } }), {
		b: { B9: { healthPlugin: 10, healthPluginBrowser: 7 } },
	});

	// End-to-end: placeholder files fail 5-b with the named placeholder error, while `placeholder: ['a']` does not,
	// and a shortfall in `written` names `written` (matching Milestone A's post-exit pattern, #2657/#2998).
	const dir = mkdtempSync(join(tmpdir(), 'loam-exit-p5b-'));
	const written = join(dir, 'minimums.json');
	try {
		const { minimums, ...input } = p5b();
		const problem = `${written} holds placeholder counts, not a manual run's: set them from the runs' --print-minimums`;
		writeFileSync(written, JSON.stringify({ placeholder: ['b'], minimums: { b: minimums } }));
		assert.deepEqual(checkExit({ ...input, minimumsFiles: { '5-b': written } }).problems, [
			problem,
		]);
		writeFileSync(written, JSON.stringify({ placeholder: true, minimums: { b: minimums } }));
		assert.deepEqual(checkExit({ ...input, minimumsFiles: { '5-b': written } }).problems, [
			problem,
		]);
		writeFileSync(written, JSON.stringify({ placeholder: ['a'], minimums: { b: minimums } }));
		assert.deepEqual(checkExit({ ...input, minimumsFiles: { '5-b': written } }).problems, []);
		writeFileSync(
			written,
			JSON.stringify({
				minimums: { b: { ...minimums, B9: { healthPlugin: 10, healthPluginBrowser: 7 } } },
			})
		);
		assert.deepEqual(checkExit({ ...input, minimumsFiles: { '5-b': written } }).problems, [
			`P5-B9: 1 passing titles in Health plugin units, fewer than the 10 ${written} records`,
			`P5-B9: 1 passing titles in Health plugin browser, fewer than the 7 ${written} records`,
		]);
		writeFileSync(written, JSON.stringify({ placeholder: true, minimums: { b: {} } }));
		assert.deepEqual(
			checkExit({ ...input, minimums, minimumsFiles: { '5-b': written } }).problems,
			[]
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}

	// Bidirectional row + per-row Place parity against Section 18 (excluding P5-B-opt) and places table coverage.
	const spec = readFileSync(join(root, 'endpoints/loam/docs/phases/5-copilot/spec.md'), 'utf8');
	const rows = spec
		.split('\n')
		.filter((entry) => /^\| P5-B\d+ \|/.test(entry))
		.map((entry) => entry.split(' | '));
	assert.equal(rows.length, 10);
	const keyOf = {
		'Kernel units': 'kernelUnits',
		'Manifest units': 'manifestUnits',
		'CLI units': 'cliUnits',
		'Console units': 'consoleUnits',
		Chromium: 'chromium',
		'Desktop on Linux': 'desktopLinux',
		'Desktop on Windows': 'desktopWindows',
		'Health plugin units': 'healthPlugin',
		'Health plugin browser': 'healthPluginBrowser',
	};
	const placed = rows.map(([id, , , place]) => [
		id.slice(5),
		place
			.split('; ')
			.map((name) => keyOf[name.replace(/ \(.*\)$/, '')])
			.sort(),
	]);
	assert.ok(
		placed.every(([, keys]) => keys.every(Boolean)),
		JSON.stringify(placed)
	);
	assert.deepEqual(
		P5_B_ROWS.map(({ row, in: places }) => [row, [...places].sort()]),
		placed
	);
	for (const key of [
		'manifestUnits',
		'cliUnits',
		'consoleUnits',
		'healthPlugin',
		'healthPluginBrowser',
	]) {
		assert.ok(spec.includes(`\`${LOCATIONS[key].step}\``), key);
		assert.ok(spec.includes(`\`${LOCATIONS[key].job}\``), key);
	}
	assert.match(spec, /^\| P5-B-opt \|.*excluded from `--milestone b` exit check/m);
	for (const [key, pkg] of [
		['manifestUnits', 'manifest'],
		['cliUnits', 'cli'],
		['consoleUnits', 'console'],
	]) {
		assert.ok(spec.includes(`\`endpoints/loam/packages/${pkg}\` package`), pkg);
		assert.ok(
			LOCATIONS[key].within.test(`endpoints/loam/packages/${pkg} test: ✓ src/a.test.ts > x`),
			key
		);
		assert.ok(
			!LOCATIONS[key].within.test(`endpoints/loam/packages/${pkg}-x test: ✓ src/a.test.ts > x`),
			key
		);
	}
});

// Phase 5's milestone C (`--phase 5 --milestone c`, 2 runs) and combined phase 5 exit (`--phase 5`, 4 runs).
const p5cMinimums = () =>
	Object.fromEntries(
		P5_C_ROWS.map(({ row, in: places }) => [
			row,
			Object.fromEntries(places.map((place) => [place, 1])),
		])
	);
const p5cLogLines = () =>
	[
		pkgUnit('kernel', '✓ src/identity/step16-hosted-phase4.test.ts > P5-C1: routes writes 3ms'),
		line(LOCATIONS.hostUnits, ' ✓ src/kernel-call.test.ts > P5-C1: serves Step 16 writes 5ms'),
		pkgUnit('kernel', '✓ src/identity/step16-hosted-phase4.test.ts > P5-C2: A6 refusals 2ms'),
		line(LOCATIONS.hostUnits, ' ✓ src/relay/route.test.ts > P5-C2: honors messageBytes 4ms'),
		line(LOCATIONS.hostUnits, ' ✓ src/mcp.test.ts > P5-C3: connected MCP reads 6ms'),
		pkgUnit('identity', '✓ src/mcp-step16.test.ts > P5-C3: live standing re-verification 4ms'),
		pkgUnit('manifest', '✓ src/read-server.test.ts > P5-C4: [copilot.<id>] config 2ms'),
		pkgUnit('cli', '✓ src/deployment-cli.test.ts > P5-C4: requires sandbox origin 3ms'),
		line(LOCATIONS.hostUnits, ' ✓ src/module.test.ts > P5-C4: HostModule seam 5ms'),
		line(LOCATIONS.hostUnits, ' ✓ src/copilot-module.test.ts > P5-C5: api/copilot/model 6ms'),
		pkgUnit('web', '✓ src/copilot-hosted.test.ts > P5-C5: hosted model transport 3ms'),
		line(LOCATIONS.hostUnits, ' ✓ src/copilot-call.test.ts > P5-C6: api/copilot/call 5ms'),
		pkgUnit('identity', '✓ src/copilot-step17.test.ts > P5-C6: server copilot principal 4ms'),
		pkgUnit('kernel', '✓ src/identity/step17-hosted-copilot.test.ts > P5-C6: RAISED handoff 5ms'),
		line(
			LOCATIONS.hosted,
			' ✓ test/hosted/copilot.test.ts > P6-X1: hosted copilot end-to-end on one loam-host process 900ms'
		),
	].join('\n');

const p5c = () => {
	const base = p5();
	return {
		loam: base.loam,
		ci: base.ci,
		log: `${base.log}\n${p5cLogLines()}\n`,
		phase: '5-c',
		minimums: p5cMinimums(),
	};
};

const p5All = () => {
	const b = p5b();
	const a = p5();
	return {
		loam: b.loam,
		ci: b.ci,
		desktop: b.desktop,
		plugins: b.plugins,
		log: `${b.log}\n${p5cLogLines()}\n`,
		desktopLog: b.desktopLog,
		pluginsLog: b.pluginsLog,
		phase: 5,
		minimums: { ...a.minimums, ...b.minimums, ...p5cMinimums() },
	};
};

test('Milestone C: all green passes across 2 runs, counting P5-C1 to P5-C6 and P6-X1 in every place', () => {
	const { problems, report, observed } = checkExit(p5c());
	assert.deepEqual(problems, []);
	assert.ok(!report.some((entry) => entry.startsWith('loam-desktop.yml')));
	assert.ok(!report.some((entry) => entry.startsWith('loam-plugins.yml')));
	assert.deepEqual(report.slice(3), [
		'P5-C1: Kernel units 1; Units, `loam-host` 1',
		'P5-C2: Kernel units 1; Units, `loam-host` 1',
		'P5-C3: Units, `loam-host` 1; Identity units 1',
		'P5-C4: Manifest units 1; CLI units 1; Units, `loam-host` 1',
		'P5-C5: Units, `loam-host` 1; Web units 1',
		'P5-C6: Units, `loam-host` 1; Identity units 1; Kernel units 1',
		'P6-X1: Hosted 1',
		"Section 16's bundle rows: Bundle budget JavaScript, minified 345700 of 346000, JavaScript, gzip 102898 of 103600, The `copilot-panel` chunk 66021 of 72800, The copilot runtime for `anthropic` and `test`, gzip 95985 of 120000, The copilot runtime for the OpenAI kinds 95847 of 120000",
	]);
	assert.deepEqual(observed, p5c().minimums);
	assert.deepEqual(minimumsShape('5-c', { C1: { kernelUnits: 2, hostUnits: 1 } }), {
		c: { C1: { kernelUnits: 2, hostUnits: 1 } },
	});
});

test('Milestone C & Phase 5 exit: parseArgs accepts 2 ids for 5-c and 4 ids for combined --phase 5', () => {
	assert.deepEqual(parseArgs(['1', '2', '--phase', '5', '--milestone', 'c', '--print-minimums']), {
		ids: ['1', '2'],
		phase: '5-c',
		allowRerun: false,
		printMinimums: true,
	});
	assert.deepEqual(parseArgs(['1', '2', '3', '4', '--phase', '5', '--allow-rerun']), {
		ids: ['1', '2', '3', '4'],
		phase: 5,
		allowRerun: true,
		printMinimums: false,
	});
	for (const argv of [
		['1', '--phase', '5', '--milestone', 'c'],
		['1', '2', '3', '--phase', '5', '--milestone', 'c'],
		['1', '2', '3', '4', '--phase', '5', '--milestone', 'c'],
		['1', '2', '--phase', '5'],
		['1', '2', '3', '--phase', '5'],
		['1', '2', '3', '4', '5', '--phase', '5'],
		['1', '2', '--phase', '6'],
		['1', '2', '3', '4', '--phase', '6'],
	])
		assert.equal(parseArgs(argv), null, argv.join(' '));
});

test('Milestone C: per-package places isolate identityUnits, webUnits, hostUnits and hosted, and condition 3 checks P5-S9 and P6-X1 without unrelated P6 rows', () => {
	// Moving a web unit P5-C5 title into kernel does not satisfy webUnits.
	const wrongWeb = p5c();
	wrongWeb.log = wrongWeb.log.replace(
		'endpoints/loam/packages/web test: ✓ src/copilot-hosted.test.ts',
		'endpoints/loam/packages/kernel test: ✓ src/copilot-hosted.test.ts'
	);
	assert.deepEqual(problemsOf(wrongWeb), [
		'P5-C5: no passing title in Web units ("Build, unit and Chromium", step "Unit suites with coverage")',
	]);

	// Moving an identity unit P5-C3 title into kernel does not satisfy identityUnits.
	const wrongIdentity = p5c();
	wrongIdentity.log = wrongIdentity.log.replace(
		'endpoints/loam/packages/identity test: ✓ src/mcp-step16.test.ts',
		'endpoints/loam/packages/kernel test: ✓ src/mcp-step16.test.ts'
	);
	assert.deepEqual(problemsOf(wrongIdentity), [
		'P5-C3: no passing title in Identity units ("Build, unit and Chromium", step "Unit suites with coverage")',
	]);

	// Moving a hostUnits P5-C1 title into kernel units does not satisfy hostUnits.
	const wrongHostUnits = p5c();
	wrongHostUnits.log = wrongHostUnits.log.replace(
		line(LOCATIONS.hostUnits, ' ✓ src/kernel-call.test.ts > P5-C1: serves Step 16 writes 5ms'),
		pkgUnit('kernel', '✓ src/kernel-call.test.ts > P5-C1: serves Step 16 writes 5ms')
	);
	assert.deepEqual(problemsOf(wrongHostUnits), [
		'P5-C1: no passing title in Units, `loam-host` ("Hosted development profile", step "The hosted server\'s unit suites with coverage")',
	]);

	// Moving P6-X1 from hosted to chromium does not satisfy Hosted.
	const wrongHosted = p5c();
	wrongHosted.log = wrongHosted.log.replace(
		`${LOCATIONS.hosted.job}\t${LOCATIONS.hosted.step}\t`,
		`${LOCATIONS.chromium.job}\t${LOCATIONS.chromium.step}\t`
	);
	assert.deepEqual(problemsOf(wrongHosted), [
		'P6-X1: no passing title in Hosted ("Hosted development profile", step "Hosted criterion against the development profile")',
	]);

	// P6-X1 shortfall uses the P6-X1 prefix, never P5-X1.
	const shortX1 = p5c();
	shortX1.minimums.X1.hosted = 2;
	assert.deepEqual(problemsOf(shortX1), [
		`P6-X1: 1 passing titles in Hosted, fewer than the 2 ${P5_MINIMUMS_FILE} records`,
	]);

	// A skipped P5-S9-<n> title fails condition 3 in both 5-c and combined 5.
	const skippedS9Line = line(
		LOCATIONS.chromium,
		'   ↓ test/browser/host-setup.test.ts > Step 9d: host-setup > P5-S9-1: host-setup has zero axe violations in light'
	);
	const skippedS9c = p5c();
	skippedS9c.log += `${skippedS9Line}\n`;
	assert.deepEqual(problemsOf(skippedS9c), [
		`P5-S9-1 is marked skip in "${LOCATIONS.chromium.job}", step "${LOCATIONS.chromium.step}": ↓ test/browser/host-setup.test.ts > Step 9d: host-setup > P5-S9-1: host-setup has zero axe violations in light`,
	]);
	const skippedS9All = p5All();
	skippedS9All.log += `${skippedS9Line}\n`;
	assert.deepEqual(problemsOf(skippedS9All), problemsOf(skippedS9c));

	// A skipped or failed P6-X1 title fails condition 3 (even off-place in desktopLog under combined 5),
	// while an unrelated P6-H9 title does not pollute 5-c.
	const skippedX1 = p5c();
	skippedX1.log += `${line(LOCATIONS.hosted, ' ↓ test/hosted/copilot.test.ts > P6-X1: skipped check')}\n`;
	assert.deepEqual(problemsOf(skippedX1), [
		'P6-X1 is marked skip in "Hosted development profile", step "Hosted criterion against the development profile": ↓ test/hosted/copilot.test.ts > P6-X1: skipped check',
	]);

	const offPlaceX1 = p5All();
	offPlaceX1.desktopLog = withSuiteLine(
		offPlaceX1,
		'Desktop on Linux',
		' × test/other.test.ts > P6-X1: unexpected desktop failure 5ms'
	);
	assert.deepEqual(problemsOf(offPlaceX1), [
		'P6-X1 is marked fail in "Desktop on Linux", step "Desktop suite under tauri-driver": × test/other.test.ts > P6-X1: unexpected desktop failure 5ms',
	]);

	const unrelatedP6 = p5c();
	unrelatedP6.log += `${line(LOCATIONS.hosted, ' ↓ test/hosted/other.test.ts > P6-H9: unrelated milestone row')}\n`;
	assert.deepEqual(problemsOf(unrelatedP6), []);
});

test('Phase 5 exit: combined --phase 5 checks milestones A, B and C across all four runs and fails closed on placeholders', () => {
	const { problems, report, observed } = checkExit(p5All());
	assert.deepEqual(problems, []);
	assert.equal(report.length, 5 + P5_A_ROWS.length + P5_B_ROWS.length + P5_C_ROWS.length + 1);
	assert.ok(
		report.includes('P5-A1: Kernel units 1; Chromium 1; Desktop on Linux 1; Desktop on Windows 1')
	);
	assert.ok(report.includes('P5-B9: Health plugin units 1; Health plugin browser 1'));
	assert.ok(report.includes('P5-C6: Units, `loam-host` 1; Identity units 1; Kernel units 1'));
	assert.ok(report.includes('P6-X1: Hosted 1'));
	assert.deepEqual(observed, p5All().minimums);
	assert.deepEqual(minimumsShape(5, observed), {
		a: p5().minimums,
		b: p5b().minimums,
		c: p5c().minimums,
	});

	// Missing desktop or plugins fails closed.
	const { plugins: _, ...noPlugins } = p5All();
	assert.equal(
		problemsOf(noPlugins)[0],
		'phase 5 reads four runs: no loam-plugins.yml run and log were given, the fourth id'
	);
	const { desktop: __, ...noDesktop } = p5All();
	assert.equal(
		problemsOf(noDesktop)[0],
		'phase 5 reads four runs: no loam-desktop.yml run and log were given, the third id'
	);

	// Placeholder gating: placeholder: ['c'] fails both 5-c and combined 5 while leaving 5-a and 5-b green;
	// placeholder: ['a'] or ['b'] also fails combined 5; a row placed in the wrong milestone section does not satisfy its milestone.
	const dir = mkdtempSync(join(tmpdir(), 'loam-exit-p5c-'));
	const written = join(dir, 'minimums.json');
	try {
		const { minimums: _, ...aInput } = p5();
		const { minimums: __, ...bInput } = p5b();
		const { minimums: cMins, ...cInput } = p5c();
		const { minimums: allMins, ...allInput } = p5All();
		const shapeAll = minimumsShape(5, allMins);
		const problem = `${written} holds placeholder counts, not a manual run's: set them from the runs' --print-minimums`;

		writeFileSync(written, JSON.stringify({ placeholder: ['c'], minimums: shapeAll }));
		assert.deepEqual(checkExit({ ...aInput, minimumsFiles: { '5-a': written } }).problems, []);
		assert.deepEqual(checkExit({ ...bInput, minimumsFiles: { '5-b': written } }).problems, []);
		assert.deepEqual(checkExit({ ...cInput, minimumsFiles: { '5-c': written } }).problems, [
			problem,
		]);
		assert.deepEqual(checkExit({ ...allInput, minimumsFiles: { 5: written } }).problems, [problem]);

		for (const placeholder of [['a'], ['b']]) {
			writeFileSync(written, JSON.stringify({ placeholder, minimums: shapeAll }));
			assert.deepEqual(checkExit({ ...cInput, minimumsFiles: { '5-c': written } }).problems, []);
			assert.deepEqual(
				checkExit({ ...allInput, minimumsFiles: { 5: written } }).problems,
				[problem],
				JSON.stringify(placeholder)
			);
		}

		writeFileSync(written, JSON.stringify({ minimums: shapeAll }));
		assert.deepEqual(checkExit({ ...cInput, minimumsFiles: { '5-c': written } }).problems, []);
		assert.deepEqual(checkExit({ ...allInput, minimumsFiles: { 5: written } }).problems, []);

		// Putting C1 under `a` instead of `c` must fail as missing in `c`.
		const misplaced = {
			a: { ...shapeAll.a, C1: cMins.C1 },
			b: shapeAll.b,
			c: Object.fromEntries(Object.entries(shapeAll.c).filter(([row]) => row !== 'C1')),
		};
		writeFileSync(written, JSON.stringify({ minimums: misplaced }));
		assert.deepEqual(checkExit({ ...allInput, minimumsFiles: { 5: written } }).problems, [
			`P5-C1: ${written} records no minimum for Kernel units`,
			`P5-C1: ${written} records no minimum for Units, \`loam-host\``,
		]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test('Milestone C: committed minimums hold manual run counts, placeholder state is clear, and P5_C_ROWS matches spec Section 18', () => {
	const { c } = readMinimums(P5_MINIMUMS_FILE);
	assert.equal(minimumsArePlaceholders(P5_MINIMUMS_FILE, 'c'), false);
	assert.equal(minimumsArePlaceholders(P5_MINIMUMS_FILE, ['a', 'b', 'c']), false);
	assert.deepEqual(
		Object.keys(c),
		P5_C_ROWS.map(({ row }) => row)
	);
	assert.deepEqual(
		Object.fromEntries(Object.entries(c).map(([row, places]) => [row, Object.keys(places)])),
		Object.fromEntries(P5_C_ROWS.map(({ row, in: places }) => [row, places]))
	);
	for (const { row, in: places } of P5_C_ROWS)
		for (const key of places) assert.ok(c[row]?.[key] >= 1, `${row} ${key}: ${c[row]?.[key]}`);

	const spec = readFileSync(join(root, 'endpoints/loam/docs/phases/5-copilot/spec.md'), 'utf8');
	const rows = spec
		.split('\n')
		.filter((entry) => /^\| (?:P5-C\d+|P6-X1) \|/.test(entry))
		.map((entry) => entry.split(' | '));
	assert.equal(rows.length, 7);
	const keyOf = {
		'Kernel units': 'kernelUnits',
		'Manifest units': 'manifestUnits',
		'CLI units': 'cliUnits',
		'Identity units': 'identityUnits',
		'Web units': 'webUnits',
		'Host units': 'hostUnits',
		Hosted: 'hosted',
	};
	const placed = rows.map(([id, , , place]) => [
		id.slice(2),
		place
			.split('; ')
			.map((name) => keyOf[name.replace(/ \(.*\)$/, '')])
			.sort(),
	]);
	assert.ok(
		placed.every(([, keys]) => keys.every(Boolean)),
		JSON.stringify(placed)
	);
	assert.deepEqual(
		P5_C_ROWS.map(({ row, prefix = 'P5', in: places }) => [`${prefix}-${row}`, [...places].sort()]),
		placed
	);
	for (const key of ['identityUnits', 'webUnits', 'hostUnits', 'hosted']) {
		assert.ok(spec.includes(`\`${LOCATIONS[key].step}\``), key);
		assert.ok(spec.includes(`\`${LOCATIONS[key].job}\``), key);
	}
	for (const [key, pkg] of [
		['identityUnits', 'identity'],
		['webUnits', 'web'],
	]) {
		assert.ok(spec.includes(`\`endpoints/loam/packages/${pkg}\` package`), pkg);
		assert.ok(
			LOCATIONS[key].within.test(`endpoints/loam/packages/${pkg} test: ✓ src/a.test.ts > x`),
			key
		);
		assert.ok(
			!LOCATIONS[key].within.test(`endpoints/loam/packages/${pkg}-x test: ✓ src/a.test.ts > x`),
			key
		);
	}
});

// Phase 6 full exit (`--phase 6`, step 13): 3 runs (loam, ci, desktop) on one commit, covering M1 + post-M1
// rows (E6, H9-H11, M1, I1, D1-D8, X1), all 8 section 14 browser budget rows, and P6-E8 reusing phase 3
// (local and hosted) and phase 2 (including phases 0-1).
const p6ExitMinimums = () =>
	Object.fromEntries(
		P6_EXIT_ROWS.map(({ row, in: places }) => [
			row,
			Object.fromEntries(places.map((place) => [place, 1])),
		])
	);

const p6ExitLoamRun = () => {
	const run = JSON.parse(fixture('p6-loam-run.json'));
	const hostedJob = job(run, 'Hosted development profile');
	hostedJob.steps.splice(
		hostedJob.steps.length - 2,
		0,
		{
			name: LOCATIONS.production.step,
			number: 12,
			status: 'completed',
			conclusion: 'success',
		},
		{
			name: LOCATIONS.hostedMounted.step,
			number: 13,
			status: 'completed',
			conclusion: 'success',
		}
	);
	return run;
};

const p6ExitDesktopRun = () => {
	const run = JSON.parse(fixture('p5-desktop-run.json'));
	for (const jobName of ['Desktop on Linux', 'Desktop on Windows', 'Desktop on macOS']) {
		const target = job(run, jobName);
		const buildIndex = target.steps.findIndex((entry) => entry.name === 'Build the app');
		const buildStep = target.steps[buildIndex];
		const startMs = Date.parse(buildStep.startedAt);
		const storeEndIso = new Date(startMs + 5_000).toISOString().replace('.000Z', 'Z');
		const buildStartIso = new Date(startMs + 6_000).toISOString().replace('.000Z', 'Z');
		buildStep.startedAt = buildStartIso;
		target.steps.splice(buildIndex, 0, {
			name: LOCATIONS.desktopStoreLinux.step,
			number: buildIndex + 1,
			status: 'completed',
			conclusion: 'success',
			startedAt: new Date(startMs).toISOString().replace('.000Z', 'Z'),
			completedAt: storeEndIso,
		});
		target.steps.forEach((step, index) => {
			step.number = index + 1;
		});
	}
	return run;
};

const p6ExitLoamLog = () => {
	// Combine P3/P2 fixture log lines (for P6-E8 reuse), P6 M1 fixture lines (without duplicating the
	// budget block), the 3 M3 desktop budget rows, and the post-M1 loam.yml rows (E6, H9, H10, H11, M1, I1, X1).
	const m1WithoutBudget = fixture('p6-loam-run-log.txt')
		.split('\n')
		.filter((entry) => !entry.includes(`\t${LOCATIONS.budget.step}\t`))
		.join('\n');
	return [
		fixture('p3-loam-run-log.txt'),
		line(
			LOCATIONS.budget,
			"The kernel's `late-hosted` chunk and its imports, minified 15,759     of 16,300     97%"
		),
		line(
			LOCATIONS.budget,
			"The desktop's `inbound` chunk and its imports, minified 44,181     of 44,700     99%"
		),
		line(
			LOCATIONS.budget,
			"The desktop's `desktop-store` chunk and its imports, minified 11,418     of 11,500     99%"
		),
		line(
			LOCATIONS.budget,
			"The desktop's `desktop-move` chunk and its imports, minified 6,755      of 7,000      97%"
		),
		m1WithoutBudget,
		line(
			LOCATIONS.hostUnits,
			' ✓ src/discovery.test.ts > P6-E6: validates server.json and card 4ms'
		),
		line(
			LOCATIONS.production,
			' ✓ test/hosted/production/tls-profile.test.ts > P6-H9: TLS files, SIGHUP, SMTP, doctor, health 50ms'
		),
		line(
			LOCATIONS.production,
			' ✓ test/hosted/production/behind-proxy.test.ts > P6-H10: behind a TLS proxy 40ms'
		),
		line(
			LOCATIONS.hosted,
			' ✓ test/hosted/discovery.test.ts > P6-H11: server card and discovery 20ms'
		),
		line(
			LOCATIONS.hostedMounted,
			' ✓ test/hosted/mounted/hosted-relay-umbel.test.ts > P6-M1: mounted suite on hosted relay 90ms'
		),
		line(
			LOCATIONS.image,
			' ✓ test/hosted/image/image.test.ts > P6-I1: OCI image builds and runs 120ms'
		),
		line(
			LOCATIONS.hosted,
			' ✓ test/hosted/copilot.test.ts > P6-X1: hosted copilot end-to-end 90ms'
		),
	].join('\n');
};

const p6ExitDesktopLog = () =>
	[
		line(LOCATIONS.desktopLinux, ' ✓ test/boot.test.ts > P6-D1: desktop shell boots on Linux 50ms'),
		line(
			LOCATIONS.desktopWindows,
			' ✓ test/boot.test.ts > P6-D1: desktop shell boots on Windows 50ms'
		),
		line(
			LOCATIONS.desktopLinux,
			' ✓ test/mounts.test.ts > P6-D2: mounts over Rust host on Linux 40ms'
		),
		line(
			LOCATIONS.desktopWindows,
			' ✓ test/mounts.test.ts > P6-D2: mounts over Rust host on Windows 40ms'
		),
		line(LOCATIONS.desktopLinux, ' ✓ test/view.test.ts > P6-D3: sandboxed view on Linux 40ms'),
		line(LOCATIONS.desktopWindows, ' ✓ test/view.test.ts > P6-D3: sandboxed view on Windows 40ms'),
		line(
			LOCATIONS.desktopLinux,
			' ✓ test/capabilities.test.ts > P6-D4: capabilities on Linux 40ms'
		),
		line(
			LOCATIONS.desktopWindows,
			' ✓ test/capabilities.test.ts > P6-D4: capabilities on Windows 40ms'
		),
		line(
			LOCATIONS.desktopMacos,
			' ✓ test/macos/barrier.test.ts > P6-D4: WKWebView barrier on macOS 40ms'
		),
		line(
			LOCATIONS.desktopBuildLinux,
			' ✓ test/installers/p6-d5.test.ts > P6-D5: Linux installers 60ms'
		),
		line(
			LOCATIONS.desktopBuildWindows,
			' ✓ test/installers/p6-d5.test.ts > P6-D5: Windows installers 60ms'
		),
		line(
			LOCATIONS.desktopBuildMacos,
			' ✓ test/installers/p6-d5.test.ts > P6-D5: macOS installers 60ms'
		),
		line(LOCATIONS.desktopLinux, ' ✓ test/inbound.test.ts > P6-D6: inbound MCP on Linux 40ms'),
		line(LOCATIONS.desktopWindows, ' ✓ test/inbound.test.ts > P6-D6: inbound MCP on Windows 40ms'),
		line(
			LOCATIONS.desktopMacos,
			' ✓ test/macos/inbound.test.ts > P6-D6: inbound MCP on macOS 40ms'
		),
		line(LOCATIONS.desktopLinux, ' ✓ test/bridge.test.ts > P6-D7: stdio bridge on Linux 40ms'),
		line(LOCATIONS.desktopWindows, ' ✓ test/bridge.test.ts > P6-D7: stdio bridge on Windows 40ms'),
		line(LOCATIONS.desktopMacos, ' ✓ test/macos/inbound.test.ts > P6-D7: bridge on macOS 40ms'),
		line(LOCATIONS.desktopLinux, ' ✓ test/store-file.test.ts > P6-D8: store file on Linux 40ms'),
		line(
			LOCATIONS.desktopWindows,
			' ✓ test/store-file.test.ts > P6-D8: store file on Windows 40ms'
		),
		line(
			LOCATIONS.desktopStoreLinux,
			' ✓ test/store/store.test.ts > P6-D8: store contract on Linux 30ms'
		),
		line(
			LOCATIONS.desktopStoreWindows,
			' ✓ test/store/store.test.ts > P6-D8: store contract on Windows 30ms'
		),
		line(
			LOCATIONS.desktopStoreMacos,
			' ✓ test/store/store.test.ts > P6-D8: store contract on macOS 30ms'
		),
	].join('\n');

const p6All = () => ({
	loam: p6ExitLoamRun(),
	ci: JSON.parse(fixture('ci-run.json')),
	desktop: p6ExitDesktopRun(),
	log: p6ExitLoamLog(),
	desktopLog: p6ExitDesktopLog(),
	phase: 6,
	minimums: { ...p6().minimums, ...p6ExitMinimums() },
	minimumsByPhase: { 3: JSON.parse(fixture('p3-minimums.json')).minimums },
	phase2Minimums: JSON.parse(fixture('minimums.json')),
});

test('P6-E8: full --phase 6 exit passes all green across 3 runs, checking M1, post-M1, full budget, and phase 3+2 reuse', () => {
	const { problems, report, observed } = checkExit(p6All());
	assert.deepEqual(problems, []);
	assert.ok(report[3].startsWith('loam-desktop.yml run 42700000003'));
	assert.ok(report.includes('P6-E6: Units, `loam-host` 1'));
	assert.ok(report.includes('P6-H9: Production 1'));
	assert.ok(report.includes('P6-H10: Production 1'));
	assert.ok(report.includes('P6-H11: Hosted 1'));
	assert.ok(report.includes('P6-M1: Mounted (hosted relay) 1'));
	assert.ok(report.includes('P6-I1: Image 1'));
	assert.ok(report.includes('P6-D4: Desktop on Linux 1; Desktop on Windows 1; Desktop on macOS 1'));
	assert.ok(
		report.includes(
			'P6-D5: Desktop build on Linux 1; Desktop build on Windows 1; Desktop build on macOS 1'
		)
	);
	assert.ok(
		report.includes(
			'P6-D8: Desktop on Linux 1; Desktop on Windows 1; Desktop store on Linux 1; Desktop store on Windows 1; Desktop store on macOS 1'
		)
	);
	assert.ok(report.includes('P6-X1: Hosted 1'));
	assert.match(
		report.find((entry) => entry.startsWith('P6-E9:')),
		/The desktop's `inbound` chunk 44181 of 44700, The desktop's `desktop-store` chunk 11418 of 11500, The desktop's `desktop-move` chunk 6755 of 7000/
	);
	// P6-E8 reuses phase 3 (local and hosted) and through P3-E12 phase 2 (phases 0-1).
	assert.ok(
		report.includes(
			`P6-E8: phase 3's rows (local and hosted), in their places, at ${P3_MINIMUMS_FILE}'s counts:`
		)
	);
	assert.ok(report.includes('  P3-H1: Hosted 1'));
	assert.ok(report.includes('  P3-E16: this check, both parts'));
	assert.ok(report.includes('    P2-E13: Chromium 3; Mounted 1; Units 1'));
	assert.deepEqual(observed, p6All().minimums);
	assert.deepEqual(minimumsShape(6, observed), {
		m1: p6().minimums,
		exit: p6ExitMinimums(),
	});
});

test('P6-E8: full --phase 6 fails closed on missing desktop run, missing/off-place rows, silent steps, reused phase 3/2 failures, desktop budget, and placeholders', () => {
	// Missing desktop run fails closed.
	const { desktop: _, ...noDesktop } = p6All();
	assert.equal(
		problemsOf(noDesktop)[0],
		'phase 6 reads three runs: no loam-desktop.yml run and log were given, the third id'
	);

	// Mismatched desktop commit fails.
	const badSha = p6All();
	badSha.desktop.headSha = 'f'.repeat(40);
	assert.deepEqual(problemsOf(badSha), [
		`the runs are of different commits: loam.yml ${'0123456789abcdef'.repeat(2)}01234567, loam-desktop.yml ${'f'.repeat(40)}`,
	]);

	// Missing P6-I1 or moving P6-M1 to the wrong step fails closed.
	const wrongStep = p6All();
	wrongStep.log = without(wrongStep.log, 'P6-I1:').replace(
		`${LOCATIONS.hostedMounted.job}\t${LOCATIONS.hostedMounted.step}\t`,
		`${LOCATIONS.mounted.job}\t${LOCATIONS.mounted.step}\t`
	);
	assert.deepEqual(problemsOf(wrongStep), [
		'P6-M1: no passing title in Mounted (hosted relay) ("Hosted development profile", step "Mounted suite through the hosted relay")',
		'P6-I1: no passing title in Image ("OCI image", step "Build and run the image")',
	]);

	// Silent macOS installer step fails closed, naming the step and reason.
	const silentInstaller = p6All();
	silentInstaller.desktopLog = without(silentInstaller.desktopLog, 'P6-D5: macOS installers');
	const silentProblems = problemsOf(silentInstaller);
	assert.ok(
		silentProblems.includes(
			'Desktop build on macOS: step "Build the installers" of loam-desktop.yml\'s "Desktop on macOS" printed no Vitest result line; the macOS installer suite printed no result the check can read'
		),
		silentProblems.join('\n')
	);
	assert.ok(
		silentProblems.includes(
			'P6-D5: no passing title in Desktop build on macOS ("Desktop on macOS", step "Build the installers")'
		)
	);

	// Condition 3 in desktopLog: a skipped P6-D6 title in Desktop on macOS fails closed, and moving P6-D5 to another desktop step does not count.
	const desktopCondition3 = p6All();
	desktopCondition3.desktopLog += `\n${line(LOCATIONS.desktopMacos, ' ↓ test/macos/inbound.test.ts > P6-D6: skipped macOS check')}`;
	assert.deepEqual(problemsOf(desktopCondition3), [
		'P6-D6 is marked skip in "Desktop on macOS", step "WKWebView frame-to-IPC barrier (D153 and P6-D4)": ↓ test/macos/inbound.test.ts > P6-D6: skipped macOS check',
	]);

	const misplacedD5 = p6All();
	misplacedD5.desktopLog = misplacedD5.desktopLog.replace(
		line(
			LOCATIONS.desktopBuildLinux,
			' ✓ test/installers/p6-d5.test.ts > P6-D5: Linux installers 60ms'
		),
		line(LOCATIONS.desktopLinux, ' ✓ test/installers/p6-d5.test.ts > P6-D5: Linux installers 60ms')
	);
	assert.ok(
		problemsOf(misplacedD5).includes(
			'P6-D5: no passing title in Desktop build on Linux ("Desktop on Linux", step "Build the installers")'
		)
	);

	// Reused phase 3 hosted failure (P3-H1) and phase 2 failure (P2-E5) both fail --phase 6 under P6-E8.
	const reusedFail = p6All();
	reusedFail.log = without(without(reusedFail.log, 'P3-H1:'), 'P2-E5:');
	assert.deepEqual(problemsOf(reusedFail), [
		'P6-E8: P3-H1: no passing title in Hosted ("Hosted development profile", step "Hosted criterion against the development profile")',
		'P6-E8: P3-E12: P2-E5: no passing title in Units ("Build, unit and Chromium", step "Unit suites with coverage")',
	]);

	// Dropping a section 14 desktop budget row fails --phase 6 without breaking 6-m1.
	assert.deepEqual(readBudgetWithin(p6All().log, P6_EXIT_BUDGET_ROWS).problems, []);
	const missingDesktopBudget = p6All();
	missingDesktopBudget.log = without(
		missingDesktopBudget.log,
		"The desktop's `desktop-move` chunk"
	);
	assert.deepEqual(problemsOf(missingDesktopBudget), [
		'P6-E9: Bundle budget: no "The desktop\'s `desktop-move` chunk" row in the step\'s log',
	]);

	// Placeholder gating: placeholder: ['exit'] fails --phase 6 while leaving 6-m1 green;
	// placeholder: ['m1'] fails both; putting an exit row under m1 fails as missing in exit.
	const dir = mkdtempSync(join(tmpdir(), 'loam-exit-p6-'));
	const written = join(dir, 'minimums.json');
	try {
		const { minimums: _, ...m1Input } = p6();
		const { minimums: allMins, ...allInput } = p6All();
		const shapeAll = minimumsShape(6, allMins);
		const problem = `${written} holds placeholder counts, not a manual run's: set them from the runs' --print-minimums`;

		writeFileSync(written, JSON.stringify({ placeholder: ['exit'], minimums: shapeAll }));
		assert.deepEqual(checkExit({ ...m1Input, minimumsFiles: { '6-m1': written } }).problems, []);
		assert.deepEqual(checkExit({ ...allInput, minimumsFiles: { 6: written } }).problems, [problem]);

		writeFileSync(written, JSON.stringify({ placeholder: ['m1'], minimums: shapeAll }));
		assert.deepEqual(checkExit({ ...m1Input, minimumsFiles: { '6-m1': written } }).problems, [
			problem,
		]);
		assert.deepEqual(checkExit({ ...allInput, minimumsFiles: { 6: written } }).problems, [problem]);

		writeFileSync(written, JSON.stringify({ minimums: shapeAll }));
		assert.deepEqual(checkExit({ ...allInput, minimumsFiles: { 6: written } }).problems, []);

		const misplaced = {
			m1: { ...shapeAll.m1, I1: shapeAll.exit.I1 },
			exit: Object.fromEntries(Object.entries(shapeAll.exit).filter(([row]) => row !== 'I1')),
		};
		writeFileSync(written, JSON.stringify({ minimums: misplaced }));
		assert.deepEqual(checkExit({ ...allInput, minimumsFiles: { 6: written } }).problems, [
			`P6-I1: ${written} records no minimum for Image`,
		]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test('P6-E8: full phase 6 row table matches spec Section 19 Place column, and committed exit minimums match P6_EXIT_ROWS', () => {
	const { exit } = readMinimums(P6_MINIMUMS_FILE);
	assert.equal(minimumsArePlaceholders(P6_MINIMUMS_FILE, 'm1'), false);
	assert.equal(minimumsArePlaceholders(P6_MINIMUMS_FILE, 'exit'), false);
	assert.equal(minimumsArePlaceholders(P6_MINIMUMS_FILE, ['m1', 'exit']), false);
	assert.deepEqual(
		Object.keys(exit),
		P6_EXIT_ROWS.map(({ row }) => row)
	);
	assert.deepEqual(
		Object.fromEntries(Object.entries(exit).map(([row, places]) => [row, Object.keys(places)])),
		Object.fromEntries(P6_EXIT_ROWS.map(({ row, in: places }) => [row, places]))
	);
	for (const { row, in: places } of P6_EXIT_ROWS)
		for (const key of places)
			assert.ok(exit[row]?.[key] >= 1, `P6-${row} ${key}: ${exit[row]?.[key]}`);

	const spec = readFileSync(join(root, 'endpoints/loam/docs/phases/6-hosts/spec.md'), 'utf8');
	const section19 = spec.slice(
		spec.indexOf('## 19. Exit criterion and tests'),
		spec.indexOf('## 20. Implementation plan')
	);
	const rows = section19
		.split('\n')
		.filter((entry) => /^\| P6-[EHMIDX]\d+ \|/.test(entry))
		.map((entry) => entry.split(' | '))
		.map(([id, , place]) => {
			if (/The exit step/.test(place)) return [id.slice(5), []];
			const keys = [];
			for (const [pattern, expanded] of [
				[/\bBudget\b/, ['budget']],
				[/\bUnits\b/, ['units']],
				[/\bChromium\b/, ['chromium']],
				[/\bHost path\b/, ['host']],
				[/\bHosted\b/, ['hosted']],
				[/\bProduction\b/, ['production']],
				[/\bMounted\b/, ['hostedMounted']],
				[/\bImage\b/, ['image']],
				[/\bDesktop\b(?! macOS| store| build)/, ['desktopLinux', 'desktopWindows']],
				[/\bDesktop macOS\b/, ['desktopMacos']],
				[/\bDesktop store\b/, ['desktopStoreLinux', 'desktopStoreWindows', 'desktopStoreMacos']],
				[/\bDesktop build\b/, ['desktopBuildLinux', 'desktopBuildWindows', 'desktopBuildMacos']],
			])
				if (pattern.test(place)) keys.push(...expanded);
			return [id.slice(5), keys.sort()];
		});
	const allRows = [...P6_M1_ROWS, ...P6_EXIT_ROWS];
	assert.equal(rows.length, allRows.length);
	// Expand each multi-OS spec place to every OS key so dropping one OS job from P6_EXIT_ROWS fails;
	// only `hostUnits` collapses into `units` (D162 split).
	const normalizeUnits = (keys) =>
		[...new Set(keys.map((key) => (key === 'hostUnits' ? 'units' : key)))].sort();
	const actual = new Map(allRows.map(({ row, in: places }) => [row, normalizeUnits(places)]));
	for (const [row, expected] of rows) assert.deepEqual(actual.get(row), expected, `P6-${row}`);

	// Parse Section 19's `| Place | Workflow and job | Step |` table and check each location in its own row.
	const placeTable = new Map(
		section19
			.slice(
				section19.indexOf('| Place | Workflow and job | Step |'),
				section19.indexOf('| # | Criterion |')
			)
			.split('\n')
			.filter(
				(entry) =>
					entry.startsWith('| ') && !entry.startsWith('| Place ') && !entry.startsWith('| --- ')
			)
			.map((entry) => {
				const [, name, jobCol, stepCol] = entry.split('|').map((cell) => cell.trim());
				return [name, { jobCol, stepCol }];
			})
	);
	for (const [placeName, keys] of [
		['Units', ['units', 'hostUnits']],
		['Chromium', ['chromium']],
		['Host path', ['host']],
		['Budget', ['budget']],
		['Hosted', ['hosted']],
		['Production', ['production']],
		['Mounted', ['hostedMounted']],
		['Image', ['image']],
		['Desktop', ['desktopLinux', 'desktopWindows']],
		['Desktop macOS', ['desktopMacos']],
		['Desktop store', ['desktopStoreLinux', 'desktopStoreWindows', 'desktopStoreMacos']],
		['Desktop build', ['desktopBuildLinux', 'desktopBuildWindows', 'desktopBuildMacos']],
	]) {
		const entry = placeTable.get(placeName);
		assert.ok(entry, `Section 19 Place table missing row "${placeName}"`);
		for (const key of keys) {
			assert.ok(entry.jobCol.includes(`\`${LOCATIONS[key].job}\``), `${placeName} job for ${key}`);
			assert.ok(
				entry.stepCol.includes(`\`${LOCATIONS[key].step}\``),
				`${placeName} step for ${key}`
			);
		}
	}
});

// Phase 7's exit (`--phase 7`, step 18): three runs on one commit, phase 6's loam run with P7-A5's timing step after
// the unit step, its desktop run, and ci-run.json. The logs hold one passing title for each row in each place section
// 19 names (a scenario's chain counting for each of its rows), titles with each kind of note the tests write, and
// section 14's bundle rows; the minimums are those counts.
const P7_TEXT = {
	units: (row) =>
		`endpoints/loam/packages/kernel test:  ✓ src/builder/p7.test.ts > ${row}: a case of the row 4ms`,
	hostUnits: (row) => ` ✓ src/team-hooks.test.ts > ${row}: a case on the server 4ms`,
	p7a5Timing: (row) =>
		` ✓ src/builder/check.test.ts > ${row}: a 2 MiB draft is checked within 2 s 912ms`,
	chromium: (row) => ` ✓ |chromium| test/browser/p7.test.ts > ${row}: a case in Chromium 30ms`,
	firefox: (row) => ` ✓ |firefox| test/browser/p7.test.ts > ${row}: a case in Firefox 30ms`,
	webkit: (row) => ` ✓ |webkit| test/browser/p7.test.ts > ${row}: a case in WebKit 30ms`,
	hosted: (row) => ` ✓ test/hosted/builder-team.test.ts > ${row}: a case on the hosted lane 90ms`,
	desktopLinux: (row) => ` ✓ test/renderer.test.ts > ${row}: a case in WebKitGTK 40ms`,
	desktopWindows: (row) => ` ✓ test/renderer.test.ts > ${row}: a case in WebView2 40ms`,
	desktopMacos: (row) => ` ✓ test/macos/barrier.test.ts > ${row}: a case in WKWebView 40ms`,
};
// Titles as the tests write them, each counting once in the unit step: a note, and a scenario's chain of rows.
const P7_NOTED_UNITS = {
	A4: 'P7-A4 (D214)',
	A5: 'P7-A5 review 10',
	A6: 'P7-A6 (T5, T10, T12)',
	A9: 'P7-A9 (section 8)',
	C2: 'P7-C2 (13.4)',
	C3: 'P7-C3 (3.7)',
};
const P7_CHAINED_UNITS = new Set(['B1', 'B2']);
const P7_BUDGET_TEXT = [
	'JavaScript, minified                                 366,924    of 374,050    98%',
	'JavaScript, gzip                                     110,041    of 112,170    98%',
	"The kernel's `late` chunk and its imports, minified  203,948    of 204,830    100%",
	"The renderer frame's `bootstrap.js`, minified        16,944     of 17,290     98%",
	"The renderer frame's `kit.js`, the 18 Violet elements, gzip 33,544     of 36,000     93%",
	"The chrome's `worker` chunk, a worker app's view and handlers, minified 4,144      of 4,400      94%",
	"The chrome's `builder` chunk, the builder section, minified 21,589     of 22,030     98%",
	"The builder stage's `stage-export` and `preview-surface` chunks, minified 8,035      of 8,135      99%",
	"The builder's `stage-team` chunk, the Team view, minified 9,095      of 9,200      99%",
	"The kernel's `app-events` chunk, an app's publish checks and `app-event-append`, minified 5,078      of 5,090      100%",
	"The kernel's `kit-content` chunk, `document-content-get` and `-set`, minified 8,360      of 8,540      98%",
	"The kernel's `automation-wiring` and `-executor` chunks, the automations' commands and executor, minified 32,618     of 32,700     100%",
	"The chrome's `automations` chunk, the settings' Automations entry, minified 4,326      of 4,415      98%",
	"The chrome's `kit-editors` chunk, the text and table editors with `violet-data-grid`, minified 228,383    of 232,560    98%",
	"The kernel's `copilot-builder` chunks, the copilot's `builder` profile and its preamble, minified 20,607     of 21,020     98%",
];

const p7LoamRun = () => {
	const run = p6ExitLoamRun();
	const build = job(run, LOCATIONS.units.job);
	const at = build.steps.findIndex((step) => step.name === LOCATIONS.units.step) + 1;
	build.steps.splice(at, 0, {
		name: LOCATIONS.p7a5Timing.step,
		number: at + 1,
		status: 'completed',
		conclusion: 'success',
	});
	return run;
};

const p7Lines = (workflow) =>
	P7_ROWS.flatMap(({ row, in: places }) =>
		places
			.filter((key) => (LOCATIONS[key].workflow ?? 'loam') === workflow)
			.flatMap((key) => {
				if (key === 'units' && P7_CHAINED_UNITS.has(row))
					return row === 'B1'
						? [
								line(
									LOCATIONS.units,
									"endpoints/loam/packages/kernel test:  ✓ src/scenarios.test.ts > Loam's runner: phase 7's milestone B's scenarios > P7-B1: P7-B2: passes team-publish-approved 173ms"
								),
							]
						: [];
				const id = key === 'units' && P7_NOTED_UNITS[row] ? P7_NOTED_UNITS[row] : `P7-${row}`;
				return [line(LOCATIONS[key], P7_TEXT[key](id))];
			})
	);

const p7Minimums = () =>
	Object.fromEntries(
		P7_ROWS.map(({ row, in: places }) => [row, Object.fromEntries(places.map((key) => [key, 1]))])
	);

/** Phase 7's runs with the Chromium suite in one job, as before #902; `p7All` is them as today's workflow runs them. */
const p7Unsharded = () => ({
	loam: p7LoamRun(),
	ci: JSON.parse(fixture('ci-run.json')),
	desktop: p6ExitDesktopRun(),
	log: [
		...P7_BUDGET_TEXT.map((text) => line(LOCATIONS.budget, text)),
		...p7Lines('loam'),
		// A title of another phase, and a mention of a row mid-title, count for no P7 row.
		line(
			LOCATIONS.units,
			'endpoints/loam/packages/kernel test:  ✓ src/a.test.ts > P6-E1: not phase 7 4ms'
		),
		line(
			LOCATIONS.units,
			"endpoints/loam/packages/kernel test:  ✓ src/scenarios.test.ts > Loam's runner: phase 7's scenarios > passes usage-by-surface, which P7-A9 names nowhere 120ms"
		),
	].join('\n'),
	desktopLog: p7Lines('desktop').join('\n'),
	phase: 7,
	minimums: p7Minimums(),
});
const p7All = () => sharded(p7Unsharded());

const P7_UNITS_WHERE = '("Build, unit and Chromium", step "Unit suites with coverage")';
const P7_HOSTED_WHERE =
	'("Hosted development profile", step "Hosted criterion against the development profile")';

test('Phase 7 exit: all green passes across 3 runs, each row counted in every place section 19 names, with section 14', () => {
	const { problems, report, observed } = checkExit(p7All());
	assert.deepEqual(problems, []);
	assert.ok(report[3].startsWith('loam-desktop.yml run 42700000003'));
	for (const expected of [
		'P7-A1: Units 1',
		'P7-A2: Units 1; Chromium 1; Firefox 1; WebKit 1',
		'P7-A3: Units 1; Units, `loam-host` 1; Chromium 1; Firefox 1; WebKit 1; Desktop on Linux 1; Desktop on Windows 1; Desktop on macOS 1',
		"P7-A5: Units 1; P7-A5's timing 1",
		'P7-A6: Units 1; Chromium 1',
		'P7-B1: Units 1; Units, `loam-host` 1; Hosted 1',
		'P7-B2: Units 1; Units, `loam-host` 1',
		'P7-C2: Units 1; Units, `loam-host` 1; Chromium 1; Hosted 1',
	])
		assert.ok(report.includes(expected), expected);
	assert.match(
		report.find((entry) => entry.startsWith("Section 14's bundle rows:")),
		/^Section 14's bundle rows: Bundle budget JavaScript, minified 366924 of 374050, JavaScript, gzip 110041 of 112170, The renderer frame's `bootstrap\.js`, minified 16944 of 17290, .*The chrome's `automations` chunk 4326 of 4415$/
	);
	assert.deepEqual(observed, p7Minimums());
	assert.deepEqual(minimumsShape(7, observed), {
		a: Object.fromEntries(Object.entries(p7Minimums()).filter(([row]) => row.startsWith('A'))),
		b: Object.fromEntries(Object.entries(p7Minimums()).filter(([row]) => row.startsWith('B'))),
		c: Object.fromEntries(Object.entries(p7Minimums()).filter(([row]) => row.startsWith('C'))),
	});
});

test('Phase 7 exit: a row with no passing title in a place it names fails, by row and place, in every place kind', () => {
	// A row gone from every place: each place names it.
	const gone = p7All();
	gone.log = without(gone.log, 'P7-B3:');
	assert.deepEqual(problemsOf(gone), [
		`P7-B3: no passing title in Units ${P7_UNITS_WHERE}`,
		`P7-B3: no passing title in Hosted ${P7_HOSTED_WHERE}`,
	]);
	// One place of a row, of each kind, gone while its other places pass.
	for (const [key, row, where] of [
		['units', 'P7-A1', P7_UNITS_WHERE],
		[
			'hostUnits',
			'P7-C3',
			`("Hosted development profile", step "The hosted server's unit suites with coverage")`,
		],
		['p7a5Timing', 'P7-A5', `("Build, unit and Chromium", step "P7-A5's timing, uninstrumented")`],
		['firefox', 'P7-A4', '("Firefox suites", step "The mount, the view and the chord in Firefox")'],
		['webkit', 'P7-A2', '("WebKit suites", step "The mount, the view and the chord in WebKit")'],
		['hosted', 'P7-C2', P7_HOSTED_WHERE],
	]) {
		const input = p7All();
		input.log = input.log
			.split('\n')
			.filter(
				(entry) =>
					!(
						entry.startsWith(`${LOCATIONS[key].job}\t${LOCATIONS[key].step}\t`) &&
						entry.includes(`${row}`)
					)
			)
			.join('\n');
		assert.ok(
			problemsOf(input).includes(`${row}: no passing title in ${LOCATIONS[key].label} ${where}`),
			`${key}: ${problemsOf(input).join('\n')}`
		);
	}
	// The macOS barrier's title gone: a P6 title in the same step does not stand in for it, and the step says it is silent.
	const macos = p7All();
	macos.desktopLog = without(macos.desktopLog, 'in WKWebView').concat(
		`\n${line(LOCATIONS.desktopMacos, ' ✓ test/macos/barrier.test.ts > D153 & P6-D4 on macOS WKWebView > P6-D4: refuses invoke 40ms')}`
	);
	assert.deepEqual(problemsOf(macos), [
		'P7-A3: no passing title in Desktop on macOS ("Desktop on macOS", step "WKWebView frame-to-IPC barrier (D153 and P6-D4)")',
	]);
	// A title in the wrong step counts nowhere: the hosted job's unit step is not its hosted criterion.
	const moved = p7All();
	moved.log = moved.log.replace(
		line(LOCATIONS.hosted, P7_TEXT.hosted('P7-B4')),
		line(LOCATIONS.hostUnits, P7_TEXT.hosted('P7-B4'))
	);
	assert.deepEqual(problemsOf(moved), [`P7-B4: no passing title in Hosted ${P7_HOSTED_WHERE}`]);
	// A Firefox step that printed nothing fails by itself, naming the step, as well as each row's place there.
	const silent = p7All();
	silent.log = silent.log
		.split('\n')
		.filter((entry) => !entry.startsWith(`${LOCATIONS.firefox.job}\t`))
		.join('\n');
	const silentProblems = problemsOf(silent);
	assert.equal(
		silentProblems[0],
		'Firefox: step "The mount, the view and the chord in Firefox" of loam.yml\'s "Firefox suites" printed no Vitest result line; the Firefox suites printed no result the check can read'
	);
	assert.deepEqual(
		silentProblems.slice(1),
		['A2', 'A3', 'A4'].map(
			(row) =>
				`P7-${row}: no passing title in Firefox ("Firefox suites", step "The mount, the view and the chord in Firefox")`
		)
	);
});

test('Phase 7 exit: a missing run, job or step fails, and so does a count below its minimum or a place with none recorded', () => {
	// A run from before the Chromium suite's shards (#902) is no phase 7 run, though phase 6 accepts one.
	const unsharded = problemsOf(p7Unsharded());
	assert.ok(
		unsharded.includes('loam.yml run 42700000001: job "Chromium suite, shard 2 of 4" is missing'),
		unsharded.join('\n')
	);
	assert.deepEqual(
		checkRun(p7Unsharded().loam, WORKFLOWS.loam, {
			historicalJobs: [WORKFLOWS.loam.beforeShardsJobs],
		}),
		[]
	);
	const { desktop: _, ...noDesktop } = p7All();
	assert.equal(
		problemsOf(noDesktop)[0],
		'phase 7 reads three runs: no loam-desktop.yml run and log were given, the third id'
	);
	// A push run of the desktop workflow skips Windows: not a manual run, and the job not a success.
	const pushed = p7All();
	pushed.desktop.event = 'push';
	job(pushed.desktop, 'Desktop on Windows').conclusion = 'skipped';
	assert.deepEqual(problemsOf(pushed).slice(0, 2), [
		'loam-desktop.yml run 42700000003 was triggered by push, not workflow_dispatch, so its gates were not all open',
		'loam-desktop.yml run 42700000003: job "Desktop on Windows" is skipped, not success',
	]);
	// P7-A5's timing step missing from the loam run.
	const noTiming = p7All();
	const build = job(noTiming.loam, LOCATIONS.units.job);
	build.steps = build.steps.filter((step) => step.name !== LOCATIONS.p7a5Timing.step);
	assert.ok(
		problemsOf(noTiming).includes(
			`P7-A5's timing: job "Build, unit and Chromium" has no step "P7-A5's timing, uninstrumented"`
		)
	);
	const low = p7All();
	low.minimums.A1.units = 2;
	delete low.minimums.C3.hostUnits;
	assert.deepEqual(problemsOf(low), [
		`P7-A1: 1 passing titles in Units, fewer than the 2 ${P7_MINIMUMS_FILE} records`,
		`P7-C3: ${P7_MINIMUMS_FILE} records no minimum for Units, \`loam-host\``,
	]);
});

test('Phase 7 exit: any P7 title not a plain pass fails, in either log, and a title claims its rows by its own segment', () => {
	const input = p7All();
	input.log += `\n${line(LOCATIONS.chromium, ' ↓ |chromium| test/browser/p7.test.ts > P7-A6: a skipped case 0ms')}`;
	input.desktopLog += `\n${line(LOCATIONS.desktopWindows, ' × test/renderer.test.ts > P7-A3: a failed case 40ms')}`;
	input.log += `\n${line(LOCATIONS.units, 'endpoints/loam/packages/kernel test:  ✓ src/a.test.ts > P7-C1: a flaky case (retry x1) 4ms')}`;
	// A note the strict form does not take keeps a title from any count, never from condition 3.
	input.log += `\n${line(LOCATIONS.units, 'endpoints/loam/packages/kernel test:  ↓ src/a.test.ts > P7-A6 (section 3.7): refused 1ms')}`;
	input.log += `\n${line(LOCATIONS.units, 'endpoints/loam/packages/kernel test:  ✓ src/a.test.ts > P7-A6 (a note): counted nowhere 1ms')}`;
	assert.deepEqual(problemsOf(input), [
		'P7-A6 is marked skip in "Build, unit and Chromium", step "Chromium suite against the built shell (phase 0\'s E1 to E10, phase 1\'s so far, A1 to A3; the walk is its own job)": ↓ |chromium| test/browser/p7.test.ts > P7-A6: a skipped case 0ms',
		'P7-C1 is marked retried in "Build, unit and Chromium", step "Unit suites with coverage": endpoints/loam/packages/kernel test:  ✓ src/a.test.ts > P7-C1: a flaky case (retry x1) 4ms',
		'P7-A6 is marked skip in "Build, unit and Chromium", step "Unit suites with coverage": endpoints/loam/packages/kernel test:  ↓ src/a.test.ts > P7-A6 (section 3.7): refused 1ms',
		'P7-A3 is marked fail in "Desktop on Windows", step "Desktop suite under tauri-driver": × test/renderer.test.ts > P7-A3: a failed case 40ms',
	]);
	const claims = (title) =>
		readTitles(
			line(LOCATIONS.units, `endpoints/loam/packages/kernel test:  ✓ src/a.test.ts > ${title} 4ms`),
			'P7'
		).flatMap(({ rows }) => rows);
	assert.deepEqual(
		claims(
			"Loam's runner: phase 7's milestone B's scenarios > P7-B1: P7-B2: passes team-publish-approved"
		),
		['B1', 'B2']
	);
	for (const [title, rows] of [
		['P7-A5 review 10: a schema kept at a path', ['A5']],
		['P7-A5 review: what the first review found > a case', ['A5']],
		['P7-A6 (T5, T10, T12): a scripted session', ['A6']],
		['P7-A6 (3.7): the exemption', ['A6']],
		['P7-A6 (section 8): the preamble', ['A6']],
		['P7-A3 (D153): no message', ['A3']],
		['P7-C2 (13.4): runs nothing published', ['C2']],
		// No row: an unknown note, a row of no milestone, a mention mid-title, and another phase's title.
		['P7-A1 (a note): a case', []],
		['P7-D1: a case', []],
		["Loam's runner: phase 7's scenarios > passes usage-by-surface", []],
		['P6-D4: refuses invoke', []],
	])
		assert.deepEqual(claims(title), rows, title);
});

test("Phase 7 exit: section 14's bundle rows are read under D115, though no row's place names them", () => {
	assert.deepEqual(readBudgetWithin(p7All().log, P7_BUDGET_ROWS).problems, []);
	const missing = p7All();
	missing.log = without(missing.log, "The chrome's `automations` chunk");
	assert.deepEqual(problemsOf(missing), [
		`Section 14's bundle rows: Bundle budget: no "The chrome's \`automations\` chunk" row in the step's log`,
	]);
	const over = p7All();
	over.log = over.log.replace('16,944     of 17,290     98%', '17,300     of 17,290     OVER');
	assert.deepEqual(problemsOf(over), [
		`Section 14's bundle rows: Bundle budget: "The renderer frame's \`bootstrap.js\`, minified" is 17300, over 17290`,
	]);
});

test('Phase 7 exit: the arguments are three run ids with `--phase 7`, and the committed file fails closed while it holds placeholders', () => {
	assert.deepEqual(parseArgs(['--phase', '7', '1', '2', '3', '--print-minimums']), {
		ids: ['1', '2', '3'],
		phase: 7,
		allowRerun: false,
		printMinimums: true,
	});
	for (const argv of [
		['1', '2', '--phase', '7'],
		['1', '2', '3', '4', '--phase', '7'],
		['1', '2', '3', '--phase', '7', '--milestone', 'a'],
		['1', '2', '3', '--phase', '7', '--phase', '7'],
		['1', '2', '3', '--phase', '9'],
	])
		assert.equal(parseArgs(argv), null, argv.join(' '));
	const dir = mkdtempSync(join(tmpdir(), 'loam-exit-p7-'));
	const written = join(dir, 'minimums.json');
	try {
		const { minimums, ...input } = p7All();
		const shape = minimumsShape(7, minimums);
		const problem = `${written} holds placeholder counts, not a manual run's: set them from the runs' --print-minimums`;
		writeFileSync(written, JSON.stringify({ placeholder: ['c'], minimums: shape }));
		assert.deepEqual(checkExit({ ...input, minimumsFiles: { 7: written } }).problems, [problem]);
		writeFileSync(written, JSON.stringify({ minimums: shape }));
		assert.deepEqual(checkExit({ ...input, minimumsFiles: { 7: written } }).problems, []);
		// A milestone's row kept under another milestone's key is no minimum for it.
		const { C3, ...restC } = shape.c;
		writeFileSync(
			written,
			JSON.stringify({ minimums: { ...shape, a: { ...shape.a, C3 }, c: restC } })
		);
		assert.deepEqual(checkExit({ ...input, minimumsFiles: { 7: written } }).problems, [
			`P7-C3: ${written} records no minimum for Units`,
			`P7-C3: ${written} records no minimum for Units, \`loam-host\``,
		]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("Phase 7 exit: the row table is section 19's Place column, its places the Place table's, and the committed minimums a run's", () => {
	const spec = readFileSync(join(root, 'endpoints/loam/docs/phases/7-builder/spec.md'), 'utf8');
	const section19 = spec.slice(
		spec.indexOf('## 19. Exit criterion and tests'),
		spec.indexOf('## 20. Implementation plan')
	);
	const rows = section19
		.split('\n')
		.filter((entry) => /^\| P7-[ABC]\d+ \|/.test(entry))
		.map((entry) => entry.split(' | '))
		.map(([id, , place]) => [id.slice(5), place]);
	assert.deepEqual(
		rows.map(([row]) => row),
		P7_ROWS.map(({ row }) => row)
	);
	// Each row's places, pinned, so a place dropped from the table and the minimums together still fails here.
	const BROWSERS = ['chromium', 'firefox', 'webkit'];
	const DESKTOP = ['desktopLinux', 'desktopWindows', 'desktopMacos'];
	assert.deepEqual(Object.fromEntries(P7_ROWS.map(({ row, in: places }) => [row, places])), {
		A1: ['units'],
		A2: ['units', ...BROWSERS],
		A3: ['units', 'hostUnits', ...BROWSERS, ...DESKTOP],
		A4: ['units', 'hostUnits', ...BROWSERS],
		A5: ['units', 'p7a5Timing'],
		A6: ['units', 'chromium'],
		A7: ['units'],
		A8: ['units'],
		A9: ['units'],
		B1: ['units', 'hostUnits', 'hosted'],
		B2: ['units', 'hostUnits'],
		B3: ['units', 'hosted'],
		B4: ['units', 'hosted'],
		C1: ['units', 'chromium'],
		C2: ['units', 'hostUnits', 'chromium', 'hosted'],
		C3: ['units', 'hostUnits'],
	});
	// Each place kind of the column, and the keys that read it: Units both halves (P7-A5's timing step its own),
	// Browsers Chromium with Firefox and WebKit, Desktop the three jobs, Hosted the criterion.
	const KIND = {
		units: 'Units',
		hostUnits: 'Units',
		p7a5Timing: 'Units',
		chromium: 'Browsers',
		firefox: 'Browsers',
		webkit: 'Browsers',
		desktopLinux: 'Desktop',
		desktopWindows: 'Desktop',
		desktopMacos: 'Desktop',
		hosted: 'Hosted',
	};
	for (const [row, place] of rows) {
		const { in: places } = P7_ROWS.find((entry) => entry.row === row);
		const kinds = place.match(/\b(?:Units|Browsers|Desktop|Hosted)\b/g);
		assert.deepEqual(
			[...new Set(places.map((key) => KIND[key]))].sort(),
			[...new Set(kinds)].sort(),
			`P7-${row}`
		);
		// Every row reads the loam job's unit step, where its scenarios run too; a browser row reads Chromium; a
		// desktop row every job; a row of all three engines Firefox and WebKit too.
		assert.ok(places.includes('units'), `P7-${row}`);
		if (kinds.includes('Browsers')) assert.ok(places.includes('chromium'), `P7-${row}`);
		if (kinds.includes('Desktop'))
			for (const key of ['desktopLinux', 'desktopWindows', 'desktopMacos'])
				assert.ok(places.includes(key), `P7-${row} ${key}`);
		if (/all three engines/.test(place))
			for (const key of ['firefox', 'webkit']) assert.ok(places.includes(key), `P7-${row} ${key}`);
	}
	// The Place table names each job and step the check reads.
	const placeTable = new Map(
		section19
			.slice(
				section19.indexOf('| Place | Workflow and job | Step |'),
				section19.indexOf('| # | Criterion |')
			)
			.split('\n')
			.filter(
				(entry) =>
					entry.startsWith('| ') && !entry.startsWith('| Place ') && !entry.startsWith('| --- ')
			)
			.map((entry) => {
				const [, name, jobCol, stepCol] = entry.split('|').map((cell) => cell.trim());
				return [name, { jobCol, stepCol }];
			})
	);
	for (const [key, kind] of Object.entries(KIND)) {
		const entry = placeTable.get(kind);
		assert.ok(entry, `Section 19's Place table has no "${kind}" row`);
		assert.ok(entry.jobCol.includes(`\`${LOCATIONS[key].job}\``), `${kind} job for ${key}`);
		assert.ok(entry.stepCol.includes(`\`${LOCATIONS[key].step}\``), `${kind} step for ${key}`);
	}
	// The committed minimums: a manual run's, by milestone, each row's every place at least 1.
	assert.equal(minimumsArePlaceholders(P7_MINIMUMS_FILE, ['a', 'b', 'c']), false);
	const committed = readMinimums(P7_MINIMUMS_FILE);
	assert.deepEqual(Object.keys(committed), ['a', 'b', 'c']);
	for (const { row, in: places } of P7_ROWS) {
		const section = committed[row[0].toLowerCase()];
		assert.deepEqual(Object.keys(section[row] ?? {}), places, `P7-${row}`);
		for (const key of places)
			assert.ok(section[row][key] >= 1, `P7-${row} ${key}: ${section[row][key]}`);
	}
});

// Phase 8's exit (`--phase 8`, step 6): three runs on one commit, phase 7's loam and desktop runs, and ci-run.json. The
// logs hold one passing title for each row in each place section 6.1 names, and section 7's bundle rows; the minimums
// are those counts. Titles that name two rows in one segment, as the tests write them, are read on their own below.
const P8_TEXT = {
	units: (row) =>
		`endpoints/loam/packages/testing test:  ✓ src/p8.test.ts > ${row}: a case of the row 4ms`,
	hostUnits: (row) => ` ✓ src/skills.test.ts > ${row}: a case on the server 4ms`,
	chromium: (row) => ` ✓ |chromium| test/browser/apps/p8.test.ts > ${row}: a case in Chromium 30ms`,
	hosted: (row) => ` ✓ test/hosted/mcp.test.ts > ${row}: a case on the hosted lane 90ms`,
	desktopLinux: (row) => ` ✓ test/consumer-mail-plugin.test.ts > ${row}: a case in WebKitGTK 40ms`,
	desktopWindows: (row) => ` ✓ test/consumer-mail-plugin.test.ts > ${row}: a case in WebView2 40ms`,
};
const P8_BUDGET_TEXT = [
	...P7_BUDGET_TEXT,
	"The desktop's `inbound` chunk and its imports, minified 45,996     of 46,110     100%",
	"The desktop's lazy `inbound-skills` chunk (`direct-skills` + `use-loam`), minified 117,945    of 119,260    99%",
];

const p8Lines = (workflow) =>
	P8_ROWS.flatMap(({ row, in: places }) =>
		places
			.filter((key) => (LOCATIONS[key].workflow ?? 'loam') === workflow)
			.map((key) => line(LOCATIONS[key], P8_TEXT[key](`P8-${row}`)))
	);

const p8Minimums = () =>
	Object.fromEntries(
		P8_ROWS.map(({ row, in: places }) => [row, Object.fromEntries(places.map((key) => [key, 1]))])
	);

/** Phase 8's runs with the Chromium suite in one job, as before #902; `p8All` is them as today's workflow runs them. */
const p8Unsharded = () => ({
	loam: p7LoamRun(),
	ci: JSON.parse(fixture('ci-run.json')),
	desktop: p6ExitDesktopRun(),
	log: [
		...P8_BUDGET_TEXT.map((text) => line(LOCATIONS.budget, text)),
		...p8Lines('loam'),
		// Another phase's title, and a mention of a row mid-title, count for no P8 row.
		line(
			LOCATIONS.units,
			'endpoints/loam/packages/kernel test:  ✓ src/a.test.ts > P7-A1: not phase 8 4ms'
		),
		line(
			LOCATIONS.units,
			'endpoints/loam/packages/kernel test:  ✓ src/a.test.ts > reads skills, which P8-S2 names nowhere 4ms'
		),
	].join('\n'),
	desktopLog: p8Lines('desktop').join('\n'),
	phase: 8,
	minimums: p8Minimums(),
});
const p8All = () => sharded(p8Unsharded());

test('Phase 8 exit: all green passes across 3 runs, each row counted in every place section 6.1 names, with section 7', () => {
	const { problems, report, observed } = checkExit(p8All());
	assert.deepEqual(problems, []);
	assert.ok(report[3].startsWith('loam-desktop.yml run 42700000003'));
	for (const { row, in: places } of P8_ROWS) {
		const expected = `P8-${row}: ${places.map((key) => `${LOCATIONS[key].label} 1`).join('; ')}`;
		assert.ok(report.includes(expected), expected);
	}
	assert.deepEqual(observed, p8Minimums());
	// The third run is required, and a title gone from a place fails by name, as does a count below the file's.
	const { desktop, desktopLog, ...twoRuns } = p8All();
	assert.ok(
		problemsOf(twoRuns).includes(
			'phase 8 reads three runs: no loam-desktop.yml run and log were given, the third id'
		)
	);
	const gone = p8All();
	gone.desktopLog = without(gone.desktopLog, 'P8-C1:');
	assert.deepEqual(problemsOf(gone), [
		'P8-C1: no passing title in Desktop on Linux ("Desktop on Linux", step "Desktop suite under tauri-driver")',
		'P8-C1: no passing title in Desktop on Windows ("Desktop on Windows", step "Desktop suite under tauri-driver")',
	]);
	const low = p8All();
	low.minimums.G1.units = 2;
	delete low.minimums.S2.hostUnits;
	assert.deepEqual(problemsOf(low), [
		`P8-G1: 1 passing titles in Units, fewer than the 2 ${P8_MINIMUMS_FILE} records`,
		`P8-S2: ${P8_MINIMUMS_FILE} records no minimum for Units, \`loam-host\``,
	]);
});

test('Phase 8 exit: any P8 title not a plain pass fails, in either log, and a segment may name two rows', () => {
	const input = p8All();
	input.log += `\n${line(LOCATIONS.chromium, ' ↓ |chromium| test/browser/apps/p8.test.ts > P8-G4: a skipped case 0ms')}`;
	input.desktopLog += `\n${line(LOCATIONS.desktopLinux, ' × test/consumer-mail-plugin.test.ts > P8-C1: a failed case 40ms')}`;
	input.log += `\n${line(LOCATIONS.units, 'endpoints/loam/packages/testing test:  ✓ src/a.test.ts > P8-S1: a flaky case (retry x1) 4ms')}`;
	// A form the strict pattern does not take keeps a title from any count, never from condition 3.
	input.log += `\n${line(LOCATIONS.units, 'endpoints/loam/packages/testing test:  ↓ src/a.test.ts > P8-G2 (a note): refused 1ms')}`;
	assert.deepEqual(problemsOf(input), [
		`P8-G4 is marked skip in "Build, unit and Chromium", step "${LOCATIONS.chromium.step}": ↓ |chromium| test/browser/apps/p8.test.ts > P8-G4: a skipped case 0ms`,
		`P8-S1 is marked retried in "Build, unit and Chromium", step "Unit suites with coverage": endpoints/loam/packages/testing test:  ✓ src/a.test.ts > P8-S1: a flaky case (retry x1) 4ms`,
		`P8-G2 is marked skip in "Build, unit and Chromium", step "Unit suites with coverage": endpoints/loam/packages/testing test:  ↓ src/a.test.ts > P8-G2 (a note): refused 1ms`,
		'P8-C1 is marked fail in "Desktop on Linux", step "Desktop suite under tauri-driver": × test/consumer-mail-plugin.test.ts > P8-C1: a failed case 40ms',
	]);
	const claims = (title) =>
		readTitles(
			line(
				LOCATIONS.units,
				`endpoints/loam/packages/testing test:  ✓ src/a.test.ts > ${title} 4ms`
			),
			'P8'
		).flatMap(({ rows }) => rows);
	for (const [title, rows] of [
		['P8-G1: scaffolds a worker view', ['G1']],
		['P8-S2 / P8-S3: pre-copy skill validation > refuses symlinks', ['S2', 'S3']],
		['P8-G4 & P8-G3: guide walkthroughs in chromium > boots the built shell', ['G4', 'G3']],
		// A test that names its own row claims it alone, not its describe's.
		['P8-S2 / P8-S3: pre-copy skill validation > P8-S2: refuses symlinks', ['S2']],
		['P8-C1: loam-inbound serves use-loam (P8-S3)', ['C1']],
		// No row: a row of no kind section 6.1 has, a mention mid-title, a note, and another phase's title.
		['P8-X1: a case', []],
		['reads skills, which P8-S2 names nowhere', []],
		['P8-S2 (T7): a note', []],
		['P7-A1: a case', []],
	])
		assert.deepEqual(claims(title), rows, title);
});

test("Phase 8 exit: section 7's bundle rows, phase 7's with `inbound` and `inbound-skills`, are read under D115", () => {
	assert.deepEqual(readBudgetWithin(p8All().log, P8_BUDGET_ROWS).problems, []);
	const missing = p8All();
	missing.log = without(missing.log, "The desktop's lazy `inbound-skills` chunk");
	assert.deepEqual(problemsOf(missing), [
		`Section 7's bundle rows: Bundle budget: no "The desktop's lazy \`inbound-skills\` chunk" row in the step's log`,
	]);
	const over = p8All();
	over.log = over.log.replace('117,945    of 119,260    99%', '119,300    of 119,260    OVER');
	assert.deepEqual(problemsOf(over), [
		'Section 7\'s bundle rows: Bundle budget: "The desktop\'s lazy `inbound-skills` chunk (`direct-skills` + `use-loam`), minified" is 119300, over 119260',
	]);
});

test('Phase 8 exit: the arguments are three run ids with `--phase 8`, and the committed file fails closed while it holds placeholders', () => {
	assert.deepEqual(parseArgs(['--phase', '8', '1', '2', '3', '--print-minimums']), {
		ids: ['1', '2', '3'],
		phase: 8,
		allowRerun: false,
		printMinimums: true,
	});
	for (const argv of [
		['1', '2', '--phase', '8'],
		['1', '2', '3', '4', '--phase', '8'],
		['1', '2', '3', '--phase', '8', '--milestone', 'a'],
	])
		assert.equal(parseArgs(argv), null, argv.join(' '));
	// A run with the Chromium suite in one job, from before #902's shards, is refused (`shardsOnly`), though the
	// historical job list it matches would accept it for an earlier phase.
	const unsharded = problemsOf(p8Unsharded());
	assert.ok(
		unsharded.includes('loam.yml run 42700000001: job "Chromium suite, shard 2 of 4" is missing'),
		unsharded.join('\n')
	);
	assert.deepEqual(
		checkRun(p8Unsharded().loam, WORKFLOWS.loam, {
			historicalJobs: [WORKFLOWS.loam.beforeShardsJobs],
		}),
		[]
	);
	const dir = mkdtempSync(join(tmpdir(), 'loam-exit-p8-'));
	const written = join(dir, 'minimums.json');
	try {
		const { minimums, ...input } = p8All();
		const shape = minimumsShape(8, minimums);
		assert.deepEqual(shape, minimums);
		const problem = `${written} holds placeholder counts, not a manual run's: set them from the runs' --print-minimums`;
		writeFileSync(written, JSON.stringify({ placeholder: true, minimums: shape }));
		assert.deepEqual(checkExit({ ...input, minimumsFiles: { 8: written } }).problems, [problem]);
		writeFileSync(written, JSON.stringify({ minimums: shape }));
		assert.deepEqual(checkExit({ ...input, minimumsFiles: { 8: written } }).problems, []);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("Phase 8 exit: the row table is section 6.1's Place column, and the committed minimums a run's", () => {
	const spec = readFileSync(join(root, 'endpoints/loam/docs/phases/8-guides/spec.md'), 'utf8');
	const section = spec.slice(
		spec.indexOf('### 6.1 Automated exit rows'),
		spec.indexOf('### 6.2 Newcomer trials')
	);
	const rows = section
		.split('\n')
		.filter((entry) => /^\| `P8-[GSC]\d+` \|/.test(entry))
		.map((entry) => entry.split(' | '))
		.map(([id, , place]) => [id.slice(6, -1), place]);
	assert.deepEqual(
		rows.map(([row]) => row),
		P8_ROWS.map(({ row }) => row)
	);
	// Each row's places, pinned, so a place dropped from the table and the minimums together still fails here.
	const DESKTOP = ['desktopLinux', 'desktopWindows'];
	assert.deepEqual(Object.fromEntries(P8_ROWS.map(({ row, in: places }) => [row, places])), {
		G1: ['units'],
		G2: ['units'],
		G3: ['units', 'chromium'],
		G4: ['chromium'],
		S1: ['units'],
		S2: ['units', 'hostUnits', 'hosted'],
		S3: ['units', ...DESKTOP],
		C1: DESKTOP,
		C2: ['units'],
	});
	// Each place of the column, by the words that name it, so a place dropped from a cell fails here: the `loam` job's
	// units, `loam-host`'s, the hosted criterion, Chromium, and each desktop job.
	const PLACE = {
		units: /`loam\.yml`: Units \(/,
		hostUnits: /Units \(`loam-host`\)/,
		hosted: /Hosted \(`loam-web` hosted\)/,
		chromium: /Chromium \(`loam-web`/,
		desktopLinux: /Desktop on Linux/,
		desktopWindows: /Desktop on (?:Linux & )?Windows/,
	};
	for (const [row, place] of rows) {
		const { in: places } = P8_ROWS.find((entry) => entry.row === row);
		const named = Object.keys(PLACE).filter((key) => PLACE[key].test(place));
		assert.deepEqual(named.sort(), [...places].sort(), `P8-${row}: ${place}`);
	}
	// The committed minimums: a manual run's, each row's every place at least 1.
	assert.equal(minimumsArePlaceholders(P8_MINIMUMS_FILE), false);
	const committed = readMinimums(P8_MINIMUMS_FILE);
	assert.deepEqual(
		Object.keys(committed),
		P8_ROWS.map(({ row }) => row)
	);
	for (const { row, in: places } of P8_ROWS) {
		assert.deepEqual(Object.keys(committed[row] ?? {}), places, `P8-${row}`);
		for (const key of places)
			assert.ok(committed[row][key] >= 1, `P8-${row} ${key}: ${committed[row][key]}`);
	}
});
