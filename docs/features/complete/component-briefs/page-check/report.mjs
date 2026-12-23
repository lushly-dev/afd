#!/usr/bin/env node
/**
 * The page-check trial's results (#5569).
 *
 *   node report.mjs collect <out dir of run.mjs> > results.json    one row a run; the runs are not kept
 *   node report.mjs results.json                                   the tables
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const CHECKS = ['complete', 'mounts', 'accessible', 'manifest', 'taxonomy'];
const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'));

function row(directory) {
	const meta = readJson(join(directory, 'meta.json'));
	const { checks, stories = {}, missing = [], note } = readJson(join(directory, 'eval.json'));
	const reviewPath = join(directory, 'review.json');
	// A page that got no blind review has neither passed nor failed it: its `taxonomy` is null.
	const review = existsSync(reviewPath) ? readJson(reviewPath) : undefined;
	const from = (key) => [...new Set(Object.values(stories).flatMap((story) => story[key] ?? []))];
	// What a session said and what it was refused hold this computer's paths: neither is kept.
	const { final: _, tokens, denied, ...rest } = meta;
	return {
		...rest,
		tokens: tokens.total,
		denied: denied.length,
		passed: { ...checks, taxonomy: review ? review.violations?.length === 0 : null },
		missing,
		...(note ? { note } : {}),
		failures: from('failures'),
		consoleErrors: from('consoleErrors'),
		violations: from('violations'),
		undefinedElements: from('undefinedElements'),
		fallbackIcons: Math.max(0, ...Object.values(stories).map((story) => story.fallbackIcons ?? 0)),
		taxonomyViolations: review?.violations ?? [],
		...(review?.error ? { reviewError: review.error } : {}),
		reviewCostUsd: review?.costUsd ?? 0,
	};
}

const median = (numbers) => {
	const sorted = numbers.toSorted((a, b) => a - b);
	const half = Math.floor(sorted.length / 2);
	return sorted.length % 2 ? sorted[half] : (sorted[half - 1] + sorted[half]) / 2;
};
const sum = (numbers) => numbers.reduce((total, each) => total + each, 0);

/** Fisher's exact test, two-sided: how often chance alone splits `a` and `b` of `n` this far apart. */
function chance(a, b, n) {
	const choose = (from, take) =>
		Array.from({ length: take }, (_, i) => (from - i) / (i + 1)).reduce((x, y) => x * y, 1);
	const at = (x) => (choose(n, x) * choose(n, a + b - x)) / choose(2 * n, a + b);
	const possible = Array.from({ length: n + 1 }, (_, x) => x).filter(
		(x) => a + b - x >= 0 && a + b - x <= n
	);
	return sum(possible.map(at).filter((p) => p <= at(a) * (1 + 1e-9)));
}

/** How often a random split of the same runs differs in its means by at least this much. */
function chanceOfMeans(a, b, rounds = 20_000) {
	const all = [...a, ...b];
	const gap = (values) => Math.abs(sum(values.slice(0, a.length)) - sum(values.slice(a.length)));
	const shuffled = () =>
		all
			.map((value) => [Math.random(), value])
			.sort(([x], [y]) => x - y)
			.map(([, value]) => value);
	return (
		Array.from({ length: rounds }, shuffled).filter((each) => gap(each) >= gap(all)).length / rounds
	);
}

const [first, second] = process.argv.slice(2);
if (first === 'collect') {
	const rows = readdirSync(second, { recursive: true })
		.filter((path) => path.endsWith('/meta.json'))
		.sort()
		.map((path) => row(join(second, dirname(path))));
	console.log(JSON.stringify({ rows }, null, '\t'));
} else {
	const { rows } = readJson(first);
	for (const [model, runs] of Map.groupBy(rows, (each) => each.model)) {
		const arms = Map.groupBy(runs, ({ arm }) => arm);
		const table = (of) =>
			console.table(Object.fromEntries([...arms].map(([arm, mine]) => [arm, of(mine)])));
		const count = (mine, checks) =>
			mine.some(({ passed }) => checks.some((check) => passed[check] === null))
				? 'not reviewed'
				: mine.filter(({ passed }) => checks.every((check) => passed[check])).length;
		console.log(`\n${model}`);
		table((mine) => ({
			runs: mine.length,
			...Object.fromEntries(CHECKS.map((check) => [check, count(mine, [check])])),
			'all five': count(mine, CHECKS),
			'has undefined element': mine.filter((run) => run.undefinedElements.length).length,
			'has X icon': mine.filter((run) => run.fallbackIcons).length,
		}));
		table((mine) => ({
			tokens: median(mine.map((run) => run.tokens)),
			calls: median(mine.map((run) => run.toolCallCount)),
			seconds: Math.round(median(mine.map((run) => run.elapsedMs)) / 1000),
			cost: Number(sum(mine.map((run) => run.costUsd)).toFixed(2)),
			briefed: mine.filter((run) => run.briefs).length,
		}));
		const checked = runs.filter((run) => run.checks.length);
		console.log(
			`checked: ${checked.length} runs, ${sum(checked.map((run) => run.checks.length))} checks; first check clean ${checked.filter((run) => run.checks[0].ok).length}, last check clean ${checked.filter((run) => run.checks.at(-1).ok).length}; ${checked.filter((run) => run.screenshotsRead).length} read a screenshot`
		);
		for (const { task, run, checks } of checked.filter(({ checks: [each] }) => !each.ok))
			console.log(`  ${task}:${run} first check: ${JSON.stringify(checks[0])}`);
		for (const pair of [
			['none', 'brief'],
			['brief', 'check'],
			['brief', 'told'],
			['told', 'check'],
		]) {
			// Only the runs both groups have: the cap stopped `told` after 8 of its 15.
			const [a, b] = pair.map((arm, at) =>
				(arms.get(arm) ?? []).filter(({ task, run }) =>
					arms.get(pair[1 - at])?.some((other) => other.task === task && other.run === run)
				)
			);
			if (!a.length) continue;
			const odds = ['complete', 'mounts', 'accessible'].map((name) => {
				const [x, y] = [a, b].map((mine) => count(mine, [name]));
				return `${name} ${x} and ${y}, p = ${chance(x, y, a.length).toFixed(3)}`;
			});
			const tokens = [a, b].map((mine) => mine.map((run) => run.tokens));
			odds.push(
				`tokens ${tokens.map(median).join(' and ')}, p = ${chanceOfMeans(...tokens).toFixed(3)}`
			);
			odds.push(
				`mean cost ${[a, b].map((mine) => (sum(mine.map((run) => run.costUsd)) / mine.length).toFixed(2)).join(' and ')}`
			);
			console.log(`${pair.join(' and ')}, ${a.length} runs each: ${odds.join('; ')}`);
		}
	}
	const cost = sum(rows.map((run) => run.costUsd + run.reviewCostUsd));
	console.log(`\n$${cost.toFixed(2)} for ${rows.length} sessions and their reviews`);
}
