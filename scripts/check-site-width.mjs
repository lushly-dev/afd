#!/usr/bin/env node
/**
 * No public page of afd.dev (site/), as loaded, scrolls sideways on a phone (#4099).
 *
 * #4044 shipped because nothing measured a page's width: the home page's nav ran 5px past a 375px
 * screen and 60px past a 320px one, and `scripts/check-site.mjs` and the site's tests read files
 * without a browser. This check serves site/ locally, loads every public page in Chromium as a
 * phone (a mobile viewport with touch, so `pointer: coarse` rules apply) at each of WIDTHS, in
 * light and dark, and fails when `document.documentElement.scrollWidth` is wider than the screen,
 * naming the page, the width, the scheme and the elements that reach past the edge. A page's
 * scripts render after `load`, so the width is sampled for SETTLE_MS once the network is idle and
 * the widest sample counts. Only the page as loaded is measured, unscrolled: content shown after a
 * click (a tab, a menu, a demo's output) is still afd-site-design's checklist to check by hand.
 *
 * A measurement fails as unmeasured when the page did not answer 200, when a request failed or
 * answered an error, when a request left the local server for anything but the site's cached web
 * fonts (served from scripts/fixtures/site-fonts/ by default so the check needs no network, #4900;
 * `--live-fonts` reaches Google Fonts on scheduled runs), or when a web font did not load: each
 * would measure a page other than the one a visitor gets.
 *
 * The public pages are those afd-site-design names, every indexable page (no `noindex`, not a
 * redirect); 404.html is measured with them because any mistyped address shows it. Working pages
 * (`styleguide.html`, `fast-af/review/`) carry `noindex` and are not measured. The pages come from
 * walking site/ (`htmlPages`), and a walk that missed some would pass by checking less, so the
 * population is reconciled with two lists kept apart from it: its indexable pages must equal the
 * pages `site/sitemap.xml` lists, both ways; every public HTML file git tracks under site/ must be
 * among them; and there must be at least one indexable page. Every page must also come back
 * measured at every width and scheme.
 *
 * Playwright is Specimen's (its exact pin), as in `scripts/build-site-og.mjs`; install its
 * Chromium with `pnpm -F @lushly-dev/specimen exec playwright install chromium`.
 *
 * Usage: node scripts/check-site-width.mjs [--site <dir>] [--live-fonts]
 *   --site        a copy of site/ to check instead (its pages are still reconciled with git's list of
 *                 site/, so a copy must hold every tracked page)
 *   --live-fonts  fetch web fonts from Google Fonts instead of scripts/fixtures/site-fonts/ (for
 *                 scheduled drift checks)
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { htmlPages, isIndexable, pageUrl, sitemapUrls } from './check-site.mjs';
import { startSiteServer } from './factory-site-server.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const FONT_CACHE_DIR = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'site-fonts');
const LOCAL_FONT_PREFIX = '/afd-local/';
const FONT_DISPLAY_VALUES = new Set(['auto', 'block', 'swap', 'fallback', 'optional']);
const ALLOWED_FONT_PARAMS = new Set(['family', 'display']);

/** Phone widths in CSS pixels: the narrowest phones in use, and the most common small one. */
export const WIDTHS = [320, 375];
export const SCHEMES = ['light', 'dark'];
/** The hosts of the site's web fonts, fulfilled locally from `scripts/fixtures/site-fonts/`. */
export const FONT_HOSTS = new Set(['fonts.googleapis.com', 'fonts.gstatic.com']);
/** How long a page's width is sampled once its network is idle; scripts render after `load`. */
export const SETTLE_MS = 1000;
const SAMPLE_MS = 100;

/**
 * Parses a Google Fonts CSS2 request URL and returns `@font-face` CSS backed by `manifest`,
 * or `{ error }` when any requested family, style, weight or axis is missing from the cache.
 */
export function googleFontsCss(url, manifest) {
	let parsed;
	try {
		parsed = new URL(url);
	} catch {
		return { error: 'invalid Google Fonts URL' };
	}
	if (parsed.pathname !== '/css2') {
		return { error: `unsupported Google Fonts path ${parsed.pathname}` };
	}
	for (const key of parsed.searchParams.keys()) {
		if (!ALLOWED_FONT_PARAMS.has(key)) {
			return { error: `unsupported Google Fonts query parameter "${key}"` };
		}
	}
	const display = parsed.searchParams.get('display') ?? 'swap';
	if (!FONT_DISPLAY_VALUES.has(display)) {
		return { error: `unsupported Google Fonts display value "${display}"` };
	}
	const specs = parsed.searchParams.getAll('family');
	if (specs.length === 0) {
		return { error: 'Google Fonts request lists no family' };
	}
	const families = manifest.families ?? {};
	const blocks = [];
	for (const spec of specs) {
		const colon = spec.indexOf(':');
		const family = (colon === -1 ? spec : spec.slice(0, colon)).trim();
		const axesPart = colon === -1 ? '' : spec.slice(colon + 1);
		const familyEntry = Object.hasOwn(families, family) ? families[family] : null;
		if (!familyEntry) {
			return {
				error: `font family "${family}" is not cached in scripts/fixtures/site-fonts/manifest.json`,
			};
		}
		const requests = [];
		if (!axesPart) {
			requests.push({ style: 'normal', weight: '400' });
		} else {
			const at = axesPart.indexOf('@');
			if (at === -1) {
				return { error: `invalid Google Fonts axis specification "${spec}"` };
			}
			const axes = axesPart.slice(0, at).split(',');
			const tuples = axesPart.slice(at + 1).split(';');
			if (
				axes.some((axis) => axis !== 'wght' && axis !== 'ital') ||
				tuples.some((tuple) => !tuple)
			) {
				return { error: `unsupported Google Fonts axes in "${spec}"` };
			}
			for (const tuple of tuples) {
				const parts = tuple.split(',');
				if (parts.length !== axes.length) {
					return { error: `invalid Google Fonts axis tuple "${tuple}" in "${spec}"` };
				}
				let style = 'normal';
				let weight = '400';
				for (let i = 0; i < axes.length; i++) {
					if (axes[i] === 'ital') {
						if (parts[i] === '0') style = 'normal';
						else if (parts[i] === '1') style = 'italic';
						else return { error: `unsupported Google Fonts ital value "${parts[i]}" in "${spec}"` };
					} else {
						weight = parts[i];
					}
				}
				requests.push({ style, weight });
			}
		}
		for (const { style, weight } of requests) {
			const styleEntry = Object.hasOwn(familyEntry, style) ? familyEntry[style] : null;
			const face = styleEntry && Object.hasOwn(styleEntry, weight) ? styleEntry[weight] : null;
			if (!face) {
				return {
					error: `font "${family}" (${style} ${weight}) is not cached in scripts/fixtures/site-fonts/manifest.json`,
				};
			}
			const range = face.unicodeRange ? `\n\tunicode-range: ${face.unicodeRange};` : '';
			blocks.push(
				`@font-face {\n\tfont-family: ${JSON.stringify(family)};\n\tfont-style: ${style};\n\tfont-weight: ${weight};\n\tfont-display: ${display};\n\tsrc: url(https://fonts.gstatic.com${LOCAL_FONT_PREFIX}${encodeURIComponent(face.file)}) format('woff2');${range}\n}`
			);
		}
	}
	return { css: blocks.join('\n') };
}

/** Loads `manifest.json` and its `.woff2` buffers from `dir`. */
export function loadFontCache(dir = FONT_CACHE_DIR) {
	const manifest = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8'));
	const files = new Map();
	for (const styles of Object.values(manifest.families ?? {})) {
		for (const weights of Object.values(styles ?? {})) {
			for (const face of Object.values(weights ?? {})) {
				if (files.has(face.file)) continue;
				if (!face.file || /[\\/]|\.\./.test(face.file)) {
					throw new Error(`invalid cached font filename: ${face.file}`);
				}
				files.set(face.file, readFileSync(join(dir, face.file)));
			}
		}
	}
	return { manifest, files };
}

/** The path a page is served at, each segment encoded: `index.html` at `/`, `a/index.html` at `/a/`. */
export function servedPath(page) {
	const path = `/${page.split('/').map(encodeURIComponent).join('/')}`;
	return path.endsWith('/index.html') ? path.slice(0, -'index.html'.length) : path;
}

/** Whether a page is measured: indexable, or the 404 page every mistyped address shows. */
export function isMeasured(page, html) {
	return page === '404.html' || isIndexable(page, html);
}

/**
 * The pages to measure and any problem with that population.
 *
 * `tracked` is the independent list of the site's HTML files (paths relative to the site folder),
 * `sitemap` the URLs site/sitemap.xml lists. The pages must be exactly the listed ones plus
 * 404.html, every measured tracked page must be among them, and at least one must be indexable.
 */
export function widthPages({ siteDir, tracked, sitemap }) {
	const read = (page) => readFileSync(join(siteDir, page), 'utf8');
	const pages = htmlPages(siteDir).filter((page) => isMeasured(page, read(page)));
	const problems = [];
	if (!pages.some((page) => page !== '404.html')) {
		problems.push(`${siteDir}: no page to measure. The walk of the site found no indexable page.`);
	}
	const measured = new Set(pages);
	for (const page of tracked) {
		if (measured.has(page)) continue;
		if (!existsSync(join(siteDir, page))) {
			problems.push(`site/${page}: git tracks it, but it is not in ${siteDir}.`);
		} else if (isMeasured(page, read(page))) {
			problems.push(`site/${page}: git tracks it, but the walk of the site did not reach it.`);
		}
	}
	const listed = new Set(sitemap);
	const byUrl = new Set(pages.filter((page) => page !== '404.html').map(pageUrl));
	for (const url of sitemap) {
		if (!byUrl.has(url)) {
			problems.push(`site/sitemap.xml lists ${url}, but no public page measured is served there.`);
		}
	}
	for (const page of pages) {
		if (page !== '404.html' && !listed.has(pageUrl(page))) {
			problems.push(
				`site/${page}: measured as public, but site/sitemap.xml does not list ${pageUrl(page)}.`
			);
		}
	}
	return { pages, problems };
}

/**
 * Problems in a set of measurements: a page wider than the screen, and a page, width and scheme
 * that came back unmeasured. A measurement is `{ page, width, scheme, scrollWidth, viewportMeta,
 * offenders }` or `{ page, width, scheme, error }`; `width` is the screen's width, never the
 * page's own idea of it, and `offenders` names the outermost elements reaching past the edge.
 */
export function overflowProblems({ pages, widths, schemes, measurements }) {
	const problems = [];
	const seen = new Set();
	for (const m of measurements) {
		seen.add(`${m.page}|${m.width}|${m.scheme}`);
		const at = `site/${m.page} at ${m.width}px, ${m.scheme}`;
		if (m.error) {
			problems.push(`${at}: could not be measured: ${m.error}`);
			continue;
		}
		if (m.scrollWidth > m.width) {
			const past = m.offenders.length
				? ` Past the edge: ${m.offenders.map((o) => `${o.selector} (to ${o.right}px)`).join(', ')}.`
				: '';
			const meta = m.viewportMeta
				? ''
				: ' It has no viewport meta tag, so a phone lays it out at desktop width.';
			problems.push(
				`${at}: scrolls sideways; the page is ${m.scrollWidth}px wide in a ${m.width}px viewport.${past}${meta}`
			);
		}
	}
	for (const page of pages)
		for (const width of widths)
			for (const scheme of schemes)
				if (!seen.has(`${page}|${width}|${scheme}`))
					problems.push(`site/${page} at ${width}px, ${scheme}: no measurement came back.`);
	return problems;
}

/**
 * Runs in the page: the document's width and what reaches past the screen's edge (`edge`, the
 * width asked for, so a page cannot widen its own viewport). Shadow roots are searched too (the
 * site's components render in them). An element an ancestor clips (any `overflow-x` but visible)
 * or that is fixed to the viewport cannot widen the page, so it is not named.
 */
function measurePage(edge) {
	const root = document.documentElement;
	const parent = (element) =>
		element.assignedSlot ?? element.parentElement ?? element.getRootNode().host ?? null;
	const widens = (element) => {
		for (let at = element; at && at !== document.body; at = parent(at)) {
			const style = getComputedStyle(at);
			if (style.position === 'fixed') return false;
			if (at !== element && style.overflowX !== 'visible') return false;
		}
		return true;
	};
	const past = new Set();
	const visit = (scope) => {
		for (const element of scope.querySelectorAll('*')) {
			const box = element.getBoundingClientRect();
			if (box.width > 0 && Math.round(box.right) > edge && widens(element)) past.add(element);
			if (element.shadowRoot) visit(element.shadowRoot);
		}
	};
	if (document.body) visit(document.body);
	const describe = (element) => {
		let text = element.localName;
		if (element.id) text += `#${element.id}`;
		for (const name of [...element.classList].slice(0, 2)) text += `.${name}`;
		return text;
	};
	const offenders = [...past]
		.filter((element) => !past.has(parent(element)))
		.map((element) => ({
			selector: describe(element),
			right: Math.ceil(element.getBoundingClientRect().right),
		}))
		.sort((a, b) => b.right - a.right)
		.slice(0, 3);
	return {
		scrollWidth: root.scrollWidth,
		viewportMeta: document.querySelector('meta[name="viewport"]') !== null,
		offenders,
	};
}

/** Loads Specimen's Playwright, whose Chromium the site checks use. */
export function loadChromium() {
	return createRequire(join(REPO_ROOT, 'foundations/specimen/package.json'))('playwright').chromium;
}

/** Loads, settles and measures one page in `tab`; throws when the load was not the real page. */
async function measureOne(tab, url, width, faults) {
	const response = await tab.goto(url, { waitUntil: 'load', timeout: 30_000 });
	if (response?.status() !== 200 || response.url() !== url) {
		throw new Error(`${url} answered ${response?.status() ?? 'nothing'} at ${response?.url()}`);
	}
	// Requests off the server are refused, so idle comes quickly; a page that keeps polling is
	// measured anyway once the wait ends.
	await tab.waitForLoadState('networkidle', { timeout: 10_000 }).catch(() => {});
	const unloaded = await tab.evaluate(() =>
		document.fonts.ready.then(() =>
			[...document.fonts].filter((face) => face.status === 'error').map((face) => face.family)
		)
	);
	for (const family of new Set(unloaded)) faults.push(`the web font ${family} did not load`);
	let widest;
	for (let waited = 0; waited <= SETTLE_MS; waited += SAMPLE_MS) {
		const sample = await tab.evaluate(measurePage, width);
		if (!widest || sample.scrollWidth > widest.scrollWidth) widest = sample;
		if (waited < SETTLE_MS) await tab.waitForTimeout(SAMPLE_MS);
	}
	if (faults.length) throw new Error(faults.join('; '));
	return widest;
}

/** Launches Chromium with DNS/proxy guards when serving fonts from the local cache. */
export function launchSiteBrowser(chromium = loadChromium(), { liveFonts = false } = {}) {
	// In cached mode, disable proxies and block DNS for Google Fonts hosts so speculative
	// `<link rel="preconnect">` hints cannot reach the network or emit proxy refusals in Loam OS.
	return chromium.launch(
		liveFonts
			? undefined
			: {
					args: [
						'--no-proxy-server',
						'--host-resolver-rules=MAP fonts.googleapis.com ~NOTFOUND,MAP fonts.gstatic.com ~NOTFOUND',
					],
				}
	);
}

/** Routes cached Google Fonts locally and records any refused, failed or error responses on `tab`. */
export async function attachSiteTabGuards(tab, { siteUrl, liveFonts = false, fontCache, faults }) {
	await tab.route('**/*', (route) => {
		const url = route.request().url();
		const { hostname, origin, pathname } = new URL(url);
		if (origin === siteUrl) return route.continue();
		if (liveFonts && FONT_HOSTS.has(hostname)) return route.continue();
		if (!liveFonts && hostname === 'fonts.googleapis.com') {
			const result = googleFontsCss(url, fontCache.manifest);
			if (result.error) {
				faults.push(`refused ${url}: ${result.error}`);
				return route.abort();
			}
			return route.fulfill({
				status: 200,
				contentType: 'text/css; charset=utf-8',
				headers: { 'access-control-allow-origin': '*' },
				body: result.css,
			});
		}
		if (!liveFonts && hostname === 'fonts.gstatic.com') {
			let file = '';
			if (pathname.startsWith(LOCAL_FONT_PREFIX)) {
				try {
					file = decodeURIComponent(pathname.slice(LOCAL_FONT_PREFIX.length));
				} catch {
					file = '';
				}
			}
			const body = fontCache.files.get(file);
			if (body) {
				return route.fulfill({
					status: 200,
					contentType: 'font/woff2',
					headers: { 'access-control-allow-origin': '*' },
					body,
				});
			}
			faults.push(`refused ${url}: not in local font cache (scripts/fixtures/site-fonts/)`);
			return route.abort();
		}
		faults.push(
			`refused ${url}: only the local server and the ${liveFonts ? '' : 'cached '}web fonts are reached`
		);
		return route.abort();
	});
	tab.on('requestfailed', (request) => {
		const url = request.url();
		const reason = request.failure()?.errorText ?? 'no reason given';
		if (reason === 'net::ERR_ABORTED') return;
		if (!faults.some((fault) => fault.startsWith(`refused ${url}:`)))
			faults.push(`${url} failed (${reason})`);
	});
	tab.on('response', (response) => {
		if (response.status() >= 400) faults.push(`${response.url()} answered ${response.status()}`);
	});
}

/** Measures every page at every width and scheme, one browser context per width and scheme. */
export async function measureSite({
	siteDir,
	pages,
	widths = WIDTHS,
	schemes = SCHEMES,
	chromium = loadChromium(),
	liveFonts = false,
	fontCache = liveFonts ? null : loadFontCache(),
}) {
	const site = await startSiteServer(siteDir);
	const browser = await launchSiteBrowser(chromium, { liveFonts });
	const measureAt = async (width, scheme) => {
		const context = await browser.newContext({
			viewport: { width, height: 800 },
			isMobile: true,
			hasTouch: true,
			colorScheme: scheme,
		});
		const out = [];
		for (const page of pages) {
			// A tab of its own per page, so nothing a previous page left running lands here. What
			// went wrong while it loaded makes the measurement an error; a request cancelled
			// (ERR_ABORTED, as a page's own abort or a navigation does) is not a failure.
			const tab = await context.newPage();
			const faults = [];
			await attachSiteTabGuards(tab, { siteUrl: site.url, liveFonts, fontCache, faults });
			try {
				const widest = await measureOne(tab, `${site.url}${servedPath(page)}`, width, faults);
				out.push({ page, width, scheme, ...widest });
			} catch (error) {
				out.push({ page, width, scheme, error: String(error?.message ?? error) });
			} finally {
				await tab.close();
			}
		}
		await context.close();
		return out;
	};
	try {
		const runs = widths.flatMap((width) => schemes.map((scheme) => measureAt(width, scheme)));
		return (await Promise.all(runs)).flat();
	} finally {
		await browser.close();
		await new Promise((closed) => site.server.close(() => closed()));
	}
}

/** The site's HTML files git tracks, relative to site/. */
export function trackedPages(root = REPO_ROOT) {
	return execFileSync('git', ['ls-files', '-z', '--', 'site'], { cwd: root, encoding: 'utf8' })
		.split('\0')
		.filter((file) => file.endsWith('.html'))
		.map((file) => file.slice('site/'.length));
}

/** Every problem with the site's width at phone sizes; empty when no page scrolls sideways. */
export async function checkSiteWidth({
	siteDir,
	tracked,
	widths = WIDTHS,
	schemes = SCHEMES,
	chromium,
	liveFonts = false,
}) {
	const sitemapPath = join(siteDir, 'sitemap.xml');
	const sitemap = existsSync(sitemapPath) ? sitemapUrls(readFileSync(sitemapPath, 'utf8')) : [];
	const population = widthPages({ siteDir, tracked, sitemap });
	if (population.problems.length) return { ...population, measurements: [] };
	const measurements = await measureSite({
		siteDir,
		pages: population.pages,
		widths,
		schemes,
		liveFonts,
		...(chromium ? { chromium } : {}),
	});
	return {
		pages: population.pages,
		measurements,
		problems: overflowProblems({ pages: population.pages, widths, schemes, measurements }),
	};
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const at = process.argv.indexOf('--site');
	const liveFonts = process.argv.includes('--live-fonts');
	const siteDir = at === -1 ? join(REPO_ROOT, 'site') : resolve(process.argv[at + 1] ?? '');
	if (at !== -1 && (!process.argv[at + 1] || process.argv[at + 1].startsWith('--'))) {
		console.error('✗ --site needs a folder.');
		process.exit(2);
	}
	const { pages, measurements, problems } = await checkSiteWidth({
		siteDir,
		tracked: trackedPages(),
		liveFonts,
	});
	if (problems.length) {
		for (const problem of problems) console.error(`✗ ${problem}`);
		console.error(
			`\n${problems.length} problem(s). A page must fit ${WIDTHS.join(' and ')}px without scrolling sideways (#4099); afd-site-design's checklist has the layout rules.`
		);
		process.exit(1);
	}
	console.log(
		`✓ ${pages.length} site pages (the public ones and 404.html) fit ${WIDTHS.join(' and ')}px phones in light and dark (${measurements.length} loads)`
	);
}
