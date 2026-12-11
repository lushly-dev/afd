/**
 * The browser-free half of scripts/check-site-width.mjs (#4099): which pages it measures, how that
 * population is reconciled, and what a measurement fails on. The Chromium half runs in
 * scripts/check-site-width.browser.test.mjs, from site.yml.
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { after, describe } from 'node:test';
import {
	googleFontsCss,
	loadFontCache,
	overflowProblems,
	servedPath,
	widthPages,
} from './check-site-width.mjs';

const temps = [];
after(() => {
	for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

function site(files) {
	const dir = mkdtempSync(join(tmpdir(), 'afd-site-width-'));
	temps.push(dir);
	for (const [path, content] of Object.entries(files)) {
		mkdirSync(dirname(join(dir, path)), { recursive: true });
		writeFileSync(join(dir, path), content);
	}
	return dir;
}

const page = (head = '') => `<!doctype html><html><head>${head}</head><body></body></html>`;
const redirect = page('<script>location.replace("./")</script>');

describe('widthPages', () => {
	const hidden = page('<meta name="robots" content="noindex">');

	test('measures the public pages and 404.html, however deep, and nothing else', () => {
		const siteDir = site({
			'index.html': page(),
			'404.html': hidden,
			'old.html': redirect,
			'styleguide.html': hidden,
			'a/b/c/index.html': page(),
		});
		const { pages, problems } = widthPages({
			siteDir,
			tracked: ['404.html', 'a/b/c/index.html', 'index.html', 'old.html', 'styleguide.html'],
			sitemap: ['https://afd.dev/', 'https://afd.dev/a/b/c/'],
		});
		assert.deepEqual(problems, []);
		assert.deepEqual(pages, ['404.html', 'a/b/c/index.html', 'index.html']);
	});

	test('an empty population fails rather than passing having measured nothing', () => {
		const { pages, problems } = widthPages({
			siteDir: site({ 'old.html': redirect, 'styleguide.html': hidden }),
			tracked: ['old.html', 'styleguide.html'],
			sitemap: [],
		});
		assert.deepEqual(pages, []);
		assert.equal(problems.length, 1);
		assert.match(problems[0], /no page to measure/);
	});

	test('404.html alone is not a population: at least one indexable page is', () => {
		const { pages, problems } = widthPages({
			siteDir: site({ '404.html': hidden }),
			tracked: ['404.html'],
			sitemap: [],
		});
		assert.deepEqual(pages, ['404.html']);
		assert.equal(problems.length, 1);
		assert.match(problems[0], /found no indexable page/);
	});

	test('a tracked public page the walk does not reach fails', () => {
		// The walk skips vendor/ folders, as check-site.mjs does: a page there would go unmeasured.
		const siteDir = site({ 'index.html': page(), 'vendor/demo.html': page() });
		const { problems } = widthPages({
			siteDir,
			tracked: ['index.html', 'vendor/demo.html'],
			sitemap: ['https://afd.dev/'],
		});
		assert.deepEqual(problems, [
			'site/vendor/demo.html: git tracks it, but the walk of the site did not reach it.',
		]);
	});

	test('a tracked page missing from the folder checked fails', () => {
		const siteDir = site({ 'index.html': page() });
		const { problems } = widthPages({
			siteDir,
			tracked: ['index.html', 'gone.html'],
			sitemap: ['https://afd.dev/'],
		});
		assert.equal(problems.length, 1);
		assert.match(problems[0], /^site\/gone\.html: git tracks it, but it is not in /);
	});

	test('a sitemap URL no public page is served at fails', () => {
		const siteDir = site({ 'index.html': page(), 'old.html': redirect, 'wip.html': hidden });
		const { problems } = widthPages({
			siteDir,
			tracked: ['index.html', 'old.html', 'wip.html'],
			sitemap: [
				'https://afd.dev/',
				'https://afd.dev/tool/',
				'https://afd.dev/old.html',
				'https://afd.dev/wip.html',
			],
		});
		assert.deepEqual(problems, [
			'site/sitemap.xml lists https://afd.dev/tool/, but no public page measured is served there.',
			'site/sitemap.xml lists https://afd.dev/old.html, but no public page measured is served there.',
			'site/sitemap.xml lists https://afd.dev/wip.html, but no public page measured is served there.',
		]);
	});

	test('a public page the sitemap does not list fails', () => {
		const siteDir = site({ 'index.html': page(), 'new/index.html': page() });
		const { problems } = widthPages({
			siteDir,
			tracked: ['index.html', 'new/index.html'],
			sitemap: ['https://afd.dev/'],
		});
		assert.deepEqual(problems, [
			'site/new/index.html: measured as public, but site/sitemap.xml does not list https://afd.dev/new/.',
		]);
	});
});

describe('overflowProblems', () => {
	const fits = (page, width, scheme) => ({
		page,
		width,
		scheme,
		scrollWidth: width,
		viewportMeta: true,
		offenders: [],
	});
	const every = (pages) =>
		pages.flatMap((page) =>
			[320, 375].flatMap((width) => ['light', 'dark'].map((scheme) => fits(page, width, scheme)))
		);
	const args = (pages, measurements) => ({
		pages,
		widths: [320, 375],
		schemes: ['light', 'dark'],
		measurements,
	});

	test('pages as wide as their viewport pass', () => {
		assert.deepEqual(overflowProblems(args(['index.html'], every(['index.html']))), []);
	});

	test('a page wider than its viewport fails, naming the width, scheme and what reaches past', () => {
		const measurements = every(['index.html']);
		measurements[1] = {
			...measurements[1],
			scrollWidth: 380,
			offenders: [{ selector: 'div.nav-actions', right: 380 }],
		};
		assert.deepEqual(overflowProblems(args(['index.html'], measurements)), [
			'site/index.html at 320px, dark: scrolls sideways; the page is 380px wide in a 320px viewport. Past the edge: div.nav-actions (to 380px).',
		]);
	});

	test('a page without a viewport meta tag is told why', () => {
		const measurements = every(['a.html']);
		measurements[0] = { ...measurements[0], scrollWidth: 980, viewportMeta: false };
		assert.deepEqual(overflowProblems(args(['a.html'], measurements)), [
			'site/a.html at 320px, light: scrolls sideways; the page is 980px wide in a 320px viewport. It has no viewport meta tag, so a phone lays it out at desktop width.',
		]);
	});

	test('one pixel over fails', () => {
		const measurements = every(['a.html']);
		measurements[2] = { ...measurements[2], scrollWidth: 376 };
		assert.deepEqual(overflowProblems(args(['a.html'], measurements)), [
			'site/a.html at 375px, light: scrolls sideways; the page is 376px wide in a 375px viewport.',
		]);
	});

	test('a page, width or scheme that came back unmeasured fails', () => {
		const measurements = every(['a.html', 'b.html']).filter(
			(m) => !(m.page === 'b.html' && m.width === 375 && m.scheme === 'dark')
		);
		assert.deepEqual(overflowProblems(args(['a.html', 'b.html'], measurements)), [
			'site/b.html at 375px, dark: no measurement came back.',
		]);
	});

	test('a load that failed fails', () => {
		const measurements = every(['a.html']);
		measurements[0] = { page: 'a.html', width: 320, scheme: 'light', error: 'Timeout 30000ms' };
		assert.deepEqual(overflowProblems(args(['a.html'], measurements)), [
			'site/a.html at 320px, light: could not be measured: Timeout 30000ms',
		]);
	});
});

test('servedPath follows GitHub Pages and encodes each segment', () => {
	assert.equal(servedPath('index.html'), '/');
	assert.equal(servedPath('design/violet/index.html'), '/design/violet/');
	assert.equal(servedPath('fast-af/review/spinner.html'), '/fast-af/review/spinner.html');
	assert.equal(servedPath('c#guide.html'), '/c%23guide.html');
	assert.equal(servedPath('a b/index.html'), '/a%20b/');
});

describe('googleFontsCss', () => {
	const cache = loadFontCache();

	test('synthesizes @font-face rules for every cached site font family and weight (#4900)', () => {
		const url =
			'https://fonts.googleapis.com/css2?family=Archivo+Black&family=Space+Grotesk:wght@300;400;500;600;700&family=IBM+Plex+Mono:wght@400;500;600&family=Inter:wght@400;500;600&display=swap';
		const result = googleFontsCss(url, cache.manifest);
		assert.equal(result.error, undefined);
		assert.match(result.css, /font-family: "Archivo Black"/);
		assert.match(result.css, /font-family: "Space Grotesk"/);
		assert.match(result.css, /font-family: "IBM Plex Mono"/);
		assert.match(result.css, /font-family: "Inter"/);
		assert.match(result.css, /https:\/\/fonts\.gstatic\.com\/afd-local\/archivo-black-400\.woff2/);
		assert.equal(cache.files.size, 6);
	});

	test('refuses uncached families, weights, paths, and axes rather than passing silently', () => {
		assert.match(
			googleFontsCss('https://fonts.googleapis.com/css2?family=Not+Cached', cache.manifest).error ??
				'',
			/not cached/
		);
		assert.match(
			googleFontsCss(
				'https://fonts.googleapis.com/css2?family=IBM+Plex+Mono:wght@900',
				cache.manifest
			).error ?? '',
			/not cached/
		);
		assert.match(
			googleFontsCss('https://fonts.googleapis.com/css?family=Inter', cache.manifest).error ?? '',
			/unsupported Google Fonts path/
		);
		assert.match(
			googleFontsCss('https://fonts.googleapis.com/css2?family=Inter:opsz@14', cache.manifest)
				.error ?? '',
			/unsupported Google Fonts axes/
		);
		assert.match(
			googleFontsCss('https://fonts.googleapis.com/css2?display=swap', cache.manifest).error ?? '',
			/lists no family/
		);
	});

	test('refuses unsupported Google Fonts query parameters such as text=', () => {
		assert.match(
			googleFontsCss('https://fonts.googleapis.com/css2?family=Inter&text=A', cache.manifest)
				.error ?? '',
			/unsupported Google Fonts query parameter "text"/
		);
	});

	test('refuses Object.prototype keys in manifest lookups', () => {
		assert.match(
			googleFontsCss('https://fonts.googleapis.com/css2?family=toString', cache.manifest).error ??
				'',
			/not cached/
		);
		assert.match(
			googleFontsCss('https://fonts.googleapis.com/css2?family=Inter:wght@toString', cache.manifest)
				.error ?? '',
			/not cached/
		);
	});
});
