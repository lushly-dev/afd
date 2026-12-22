#!/usr/bin/env node
/**
 * The page-check trial's stand-in for a `specimen-check-page` command (#5569). Throwaway.
 *
 *   node check-page.mjs <draft.stories.ts>
 *
 * Opens each story of an unregistered draft in a browser and reports, as JSON: page errors, elements
 * that were never defined, accessibility violations and a screenshot's path. It exits 1 when there
 * is something to fix. PAGE_CHECK_ROOT names the built checkout of violet-elements it renders in, so
 * a session's own checkout needs no build; PAGE_CHECK_OUT, where screenshots and a log of each call
 * go. One check runs at a time.
 */
import { spawnSync } from 'node:child_process';
import { appendFileSync, copyFileSync, existsSync, mkdirSync, rmdirSync, rmSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

const [draft] = process.argv.slice(2);
const root = process.env.PAGE_CHECK_ROOT;
const out = process.env.PAGE_CHECK_OUT;
const say = (report) => {
	console.log(JSON.stringify(report, null, 2));
	appendFileSync(join(out, 'checks.jsonl'), `${JSON.stringify(report)}\n`);
	process.exitCode = report.ok ? 0 : 1;
};

if (!draft || !existsSync(draft)) {
	console.error('Usage: node check-page.mjs <draft.stories.ts>, a file that exists');
	process.exit(2);
}
// Chromium's host writes notices about this machine to stderr. They say nothing about the page.
if (!process.env.PAGE_CHECK_CHILD) {
	const child = spawnSync(process.execPath, [fileURLToPath(import.meta.url), resolve(draft)], {
		env: { ...process.env, PAGE_CHECK_CHILD: '1' },
		encoding: 'utf8',
		stdio: ['ignore', 'inherit', 'pipe'],
	});
	const errors = child.stderr.split('\n').filter((line) => !line.startsWith('specimen-host:'));
	if (errors.join('').trim()) console.error(errors.join('\n').replaceAll(root, '.'));
	process.exit(child.status ?? 2);
}

const lock = join(root, 'node_modules/.page-check-lock');
for (let waited = 0; ; waited += 100) {
	try {
		mkdirSync(lock);
		break;
	} catch (error) {
		if (error.code !== 'EEXIST' || waited > 90_000) throw error;
		await sleep(100);
	}
}
// Where the tasks put a page, so its imports and the paths in its errors are its own.
const stage = join(root, 'src/phase0');
let bench;
try {
	mkdirSync(stage);
	copyFileSync(draft, join(stage, basename(draft)));
	const { createSpecimenBench } = await import(
		pathToFileURL(join(root, 'node_modules/@lushly-dev/specimen/dist/index.js')).href
	);
	const own = (text) => String(text).replaceAll(root, '.').slice(0, 1200);
	try {
		bench = await createSpecimenBench({ root });
		const entries = bench.list().filter((entry) => entry.module.includes('src/phase0/'));
		const stories = [];
		for (const { id, exportName } of entries) {
			const { outcome, observation } = await bench.run({ id });
			const found = [outcome.a11y, outcome.settled].flatMap((check) => check?.violations ?? []);
			const violations = [
				...new Map(
					found.map(({ id: rule, impact, help, targets, details }) => [
						rule,
						{
							rule,
							impact,
							help,
							targets: targets.slice(0, 5),
							details: details.slice(0, 5).map(own),
						},
					])
				).values(),
			];
			const errors = [
				...outcome.failures
					.filter(({ category }) => !/a11y/.test(category))
					.map(({ category, message }) => `${category}: ${own(message)}`),
				...(observation?.channels.console.errors ?? []).map((error) => `console: ${own(error)}`),
			];
			const neverDefined = (observation?.completeness.visual.reasons ?? []).flatMap(
				(reason) => reason.match(/<([\w-]+)> was still undefined/)?.[1] ?? []
			);
			let screenshot = null;
			if (observation) {
				screenshot = join(out, `${exportName}.png`);
				await bench.render({ id, screenshot });
			}
			stories.push({
				story: exportName,
				ok: !errors.length && !neverDefined.length && !violations.length,
				errors,
				neverDefined,
				accessibility: violations,
				screenshot,
			});
		}
		say(
			stories.length
				? { ok: stories.every(({ ok }) => ok), stories }
				: { ok: false, error: 'No story was found in the file', stories }
		);
	} catch (error) {
		say({ ok: false, error: own(error?.message ?? error), stories: [] });
	}
} finally {
	await bench?.close();
	rmSync(stage, { recursive: true, force: true });
	rmdirSync(lock);
}
