#!/usr/bin/env node
/**
 * Capture before-and-after screenshots of AFD's static site (`site/`) for botcore-factory
 * experience review (lushly-dev/afd#3278).
 *
 * Uses Specimen's already-installed Playwright Chromium (same pattern as scripts/build-site-og.mjs)
 * and Node's built-in HTTP server — no extra browser stack or build step.
 *
 * Usage:
 *   node scripts/factory-screens.mjs --before <dir> --after <dir> --out <dir> [--changed <csv>]
 */
import { existsSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startSiteServer } from './factory-site-server.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const VIEWPORTS = [
	{ width: 'desktop', viewport: { width: 1440, height: 900 } },
	{ width: 'phone', viewport: { width: 390, height: 844 } },
];

const SHARED_DIRS = new Set(['css', 'js', 'svg', 'oauth']);

function parseArgs(argv) {
	const out = { before: '', after: '', out: '', changed: '' };
	for (let i = 0; i < argv.length; i += 1) {
		const flag = argv[i];
		if (flag === '--before' && argv[i + 1]) out.before = argv[++i];
		else if (flag === '--after' && argv[i + 1]) out.after = argv[++i];
		else if (flag === '--out' && argv[i + 1]) out.out = argv[++i];
		else if (flag === '--changed' && argv[i + 1]) out.changed = argv[++i];
	}
	if (!out.before || !out.after || !out.out) {
		throw new Error(
			'Usage: factory-screens.mjs --before <dir> --after <dir> --out <dir> [--changed <csv>]'
		);
	}
	return out;
}

function storyName(route) {
	const clean = route.replace(/\/index\.html$/, '').replace(/\.html$/, '');
	return (clean || 'home').replace(/[^a-zA-Z0-9_-]+/g, '-');
}

export function selectRoutes(changedCsv, siteDir) {
	const routes = new Set();
	const files = changedCsv
		.split(',')
		.map((s) => s.trim().replace(/\\/g, '/'))
		.filter(Boolean);

	let sharedTouched = false;
	for (const file of files) {
		if (!file.startsWith('site/')) continue;
		const rel = file.slice('site/'.length);
		const parts = rel.split('/');
		if (parts.length === 1 && rel.endsWith('.html') && rel !== '404.html') {
			routes.add(rel);
		} else if (parts.length >= 2 && SHARED_DIRS.has(parts[0])) {
			sharedTouched = true;
		} else if (parts.length >= 2) {
			const candidate = `${parts[0]}/index.html`;
			if (existsSync(join(siteDir, candidate))) {
				routes.add(candidate);
			} else {
				sharedTouched = true;
			}
		}
	}

	if (sharedTouched || routes.size === 0) {
		if (existsSync(join(siteDir, 'index.html'))) routes.add('index.html');
		if (sharedTouched && existsSync(join(siteDir, 'design', 'index.html'))) {
			routes.add('design/index.html');
		}
	}
	return [...routes].sort();
}

async function capturePage(browser, url, viewport, targetPath) {
	const page = await browser.newPage({ viewport });
	try {
		await page.goto(url, { waitUntil: 'load', timeout: 30000 });
		await page.waitForTimeout(250);
		await page.screenshot({ path: targetPath, fullPage: true });
	} finally {
		await page.close();
	}
}

async function main() {
	const args = parseArgs(process.argv.slice(2));
	const beforeSite = join(resolve(args.before), 'site');
	const afterSite = join(resolve(args.after), 'site');
	const outDir = resolve(args.out);
	if (!existsSync(beforeSite) || !existsSync(afterSite)) {
		throw new Error(`site/ directory missing in before (${beforeSite}) or after (${afterSite})`);
	}
	mkdirSync(outDir, { recursive: true });

	const routes = selectRoutes(args.changed, afterSite);
	const { chromium } = createRequire(join(REPO_ROOT, 'foundations/specimen/package.json'))(
		'playwright'
	);

	const beforeSrv = await startSiteServer(beforeSite);
	const afterSrv = await startSiteServer(afterSite);
	const browser = await chromium.launch();
	const pairs = [];
	try {
		for (const route of routes) {
			const story = storyName(route);
			for (const { width, viewport } of VIEWPORTS) {
				const beforePath = join(outDir, `${story}-${width}-before.png`);
				const afterPath = join(outDir, `${story}-${width}-after.png`);
				await capturePage(browser, `${beforeSrv.url}/${route}`, viewport, beforePath);
				await capturePage(browser, `${afterSrv.url}/${route}`, viewport, afterPath);
				pairs.push({ story, width, before: beforePath, after: afterPath });
			}
		}
	} finally {
		await browser.close();
		beforeSrv.server.close();
		afterSrv.server.close();
	}
	process.stdout.write(`${JSON.stringify({ pairs })}\n`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	main().catch((err) => {
		process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
		process.exit(1);
	});
}
