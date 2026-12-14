/**
 * scripts/check-site-width.mjs in Chromium (#4099): fixture sites served and measured as the real
 * one is, plus the real site/'s nav target and header-height invariants (#4100). site.yml runs
 * this before the width check; it needs Specimen's Playwright Chromium
 * (`pnpm -F @lushly-dev/specimen exec playwright install chromium`).
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';
import { pageUrl, sitemapUrls } from './check-site.mjs';
import {
	attachSiteTabGuards,
	checkSiteWidth,
	launchSiteBrowser,
	loadFontCache,
	SCHEMES,
	servedPath,
	trackedPages,
	widthPages,
} from './check-site-width.mjs';
import { startSiteServer } from './factory-site-server.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const temps = [];
after(() => {
	for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

function site(files) {
	const dir = mkdtempSync(join(tmpdir(), 'afd-site-width-browser-'));
	temps.push(dir);
	for (const [path, content] of Object.entries(files)) {
		mkdirSync(dirname(join(dir, path)), { recursive: true });
		writeFileSync(join(dir, path), content);
	}
	return dir;
}

const page = (body, style = '') =>
	`<!doctype html><html><head><meta name="viewport" content="width=device-width"><style>body{margin:0}${style}</style></head><body>${body}</body></html>`;

/** Checks a fixture site whose every file git would track and whose sitemap lists its pages. */
async function check(files) {
	const tracked = Object.keys(files).filter((path) => path.endsWith('.html'));
	const urls = tracked
		.filter((path) => path !== '404.html' && !/location\.replace|noindex/.test(files[path]))
		.map(pageUrl);
	const siteDir = site({
		...files,
		'sitemap.xml': `<urlset>${urls.map((url) => `<url><loc>${url}</loc></url>`).join('')}</urlset>`,
	});
	return checkSiteWidth({ siteDir, tracked });
}

test('a page that fits at every width and scheme passes, and every load is measured', async () => {
	const { pages, measurements, problems } = await check({
		'index.html': page('<p>fits</p>'),
		'tool/index.html': page('<nav style="display:flex;flex-wrap:wrap">a b c</nav>'),
	});
	assert.deepEqual(problems, []);
	assert.deepEqual(pages, ['index.html', 'tool/index.html']);
	assert.equal(measurements.length, 2 * 2 * 2);
	for (const m of measurements) assert.equal(m.scrollWidth, m.width);
});

test('a page wider than a phone fails at both widths and in both schemes, naming the element', async () => {
	const { problems } = await check({
		'index.html': page('<p>fits</p>'),
		'wide/index.html': page('<div class="nav-actions" style="width:382px">GitHub</div>'),
	});
	assert.equal(problems.length, 4);
	for (const width of [320, 375])
		for (const scheme of ['light', 'dark'])
			assert.ok(
				problems.includes(
					`site/wide/index.html at ${width}px, ${scheme}: scrolls sideways; the page is 382px wide in a ${width}px viewport. Past the edge: div.nav-actions (to 382px).`
				),
				problems.join('\n')
			);
});

test('an overflow in the dark scheme only fails in dark only', async () => {
	const { problems } = await check({
		'index.html': page(
			'<div class="wide">x</div>',
			'@media (prefers-color-scheme: dark) { .wide { width: 400px } }'
		),
	});
	assert.equal(problems.length, 2);
	assert.ok(
		problems.every((problem) => problem.includes(', dark:')),
		problems.join('\n')
	);
});

test('an overflow at 320px only fails at 320px only', async () => {
	const { problems } = await check({ 'index.html': page('<div style="min-width:340px">x</div>') });
	assert.equal(problems.length, 2);
	assert.ok(
		problems.every((problem) => problem.includes(' at 320px, ')),
		problems.join('\n')
	);
});

test('a wide element its container clips does not widen the page, and passes', async () => {
	const { problems } = await check({
		'index.html': page(
			'<div style="overflow-x:clip"><div style="width:900px">a decorative slash</div></div>'
		),
	});
	assert.deepEqual(problems, []);
});

test('a page whose script widens it after load fails, naming the element in a shadow root', async () => {
	const { problems } = await check({
		'index.html': page(
			// 900ms after load: after the network goes idle (500ms) and the first sample, so only the
			// later samples can see it.
			`<wide-card></wide-card><script>
				addEventListener('load', () => setTimeout(() => {
					const card = document.querySelector('wide-card');
					card.attachShadow({ mode: 'open' }).innerHTML = '<div class="body" style="width:500px">x</div>';
				}, 900));
			</script>`
		),
	});
	assert.equal(problems.length, 4, problems.join('\n'));
	assert.ok(
		problems.every((problem) => problem.endsWith('Past the edge: div.body (to 500px).')),
		problems.join('\n')
	);
});

test('working pages (noindex) are not measured; 404.html is', async () => {
	const { pages, problems } = await check({
		'index.html': page('<p>fits</p>'),
		'404.html': page('<div style="width:400px">lost</div>'),
		'styleguide.html': page(
			'<meta name="robots" content="noindex"><div style="width:900px">grid</div>'
		),
	});
	assert.deepEqual(pages, ['404.html', 'index.html']);
	assert.equal(problems.length, 4);
	assert.ok(
		problems.every((problem) => problem.startsWith('site/404.html at ')),
		problems.join('\n')
	);
});

test('a redirect is not measured, and a site of nothing but redirects fails as empty', async () => {
	const { pages, problems } = await check({
		'old.html': '<!doctype html><html><head><script>location.replace("./")</script></head></html>',
	});
	assert.deepEqual(pages, []);
	assert.equal(problems.length, 1);
	assert.match(problems[0], /no page to measure/);
});

test('a page cannot pass by widening its own viewport (quirks mode, a wide html element)', async () => {
	const { problems } = await check({
		'index.html':
			'<html style="width:500px"><head><meta name="viewport" content="width=device-width"></head><body>x</body></html>',
	});
	assert.equal(problems.length, 4, problems.join('\n'));
	assert.ok(
		problems.every((problem) => problem.includes('the page is 500px wide')),
		problems.join('\n')
	);
});

test('an overflow under a touch screen only (pointer: coarse) fails: the check is a phone', async () => {
	const { problems } = await check({
		'index.html': page(
			'<nav class="nav">a b c</nav>',
			'@media (any-pointer: coarse) { .nav { min-width: 500px } }'
		),
	});
	assert.equal(problems.length, 4, problems.join('\n'));
});

test('a page whose name needs encoding is measured itself, not the page its unencoded URL reaches', async () => {
	const { pages, problems } = await check({
		'index.html': page('<p>fits</p>'),
		'c#guide.html': page('<div style="width:500px">guide</div>'),
	});
	assert.deepEqual(pages, ['c#guide.html', 'index.html']);
	assert.equal(problems.length, 4, problems.join('\n'));
	assert.ok(
		problems.every((problem) => problem.startsWith('site/c#guide.html at ')),
		problems.join('\n')
	);
});

test('a page whose request fails or leaves the server is unmeasured, and fails', async () => {
	const { problems } = await check({
		'index.html': page('<link rel="stylesheet" href="missing.css"><p>styled</p>'),
		'away/index.html': page('<img src="https://example.invalid/a.png" alt="">'),
	});
	assert.equal(problems.length, 8, problems.join('\n'));
	for (const problem of problems.filter((p) => p.startsWith('site/index.html ')))
		assert.match(problem, /could not be measured: .*missing\.css answered 404/);
	for (const problem of problems.filter((p) => p.startsWith('site/away/index.html ')))
		assert.match(problem, /could not be measured: refused https:\/\/example\.invalid\/a\.png/);
});

test('a page whose web font does not load is unmeasured, and fails', async () => {
	const { problems } = await check({
		'index.html': page(
			'<p>display type</p>',
			"@font-face { font-family: Gone; src: url(gone.woff2) format('woff2') } p { font-family: Gone }"
		),
	});
	assert.equal(problems.length, 4, problems.join('\n'));
	for (const problem of problems) assert.match(problem, /the web font Gone did not load/);
});

test('a page that keeps polling neither fails itself nor the page measured after it', async () => {
	const { problems, measurements } = await check({
		'a/index.html': page(
			// Polls, and starts one more request as it is left, which the next navigation cancels.
			`<p>live</p><script>
				setInterval(() => fetch('data.json?' + Math.random()), 50);
				addEventListener('pagehide', () => fetch('data.json?leaving'));
			</script>`
		),
		'a/data.json': '{}',
		'b/index.html': page('<p>plain</p>'),
	});
	assert.deepEqual(problems, []);
	assert.equal(measurements.length, 8);
});

test('cached Google Fonts requests load locally without network, and uncached ones fail (#4900)', async () => {
	const cached =
		'https://fonts.googleapis.com/css2?family=Archivo+Black&family=Inter:wght@400;600&display=swap';
	const uncached = 'https://fonts.googleapis.com/css2?family=Unknown+Font';
	// Default cached mode blocks DNS for both Google Fonts hosts (`--host-resolver-rules`) and
	// disables proxies, so the positive page can only reach `status === 'loaded'` from the local
	// cache; if it did not load Archivo Black, the script widens the page to fail the test.
	const { problems } = await check({
		'index.html': `<!doctype html><html><head><meta name="viewport" content="width=device-width"><link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin><link rel="stylesheet" href="${cached}"><style>body{margin:0;font-family:"Archivo Black",sans-serif}</style></head><body><p>fits</p><script>
			document.fonts.ready.then(() => {
				const loaded = [...document.fonts].some((f) => f.family.replace(/['"]/g, '') === 'Archivo Black' && f.status === 'loaded');
				if (!loaded) document.body.style.width = '600px';
			});
		</script></body></html>`,
		'uncached/index.html': `<!doctype html><html><head><meta name="viewport" content="width=device-width"><link rel="stylesheet" href="${uncached}"></head><body><p>uncached</p></body></html>`,
	});
	assert.equal(problems.length, 4, problems.join('\n'));
	for (const problem of problems) {
		assert.match(problem, /^site\/uncached\/index\.html at /);
		assert.match(problem, /font family "Unknown Font" is not cached/);
	}
});

test('a malformed percent-encoded cached font URL fails cleanly as unmeasured', async () => {
	const { problems } = await check({
		'index.html': page(
			'<p>bad font url</p>',
			"@font-face { font-family: Bad; src: url(https://fonts.gstatic.com/afd-local/%E0%A4%A.woff2) format('woff2') } p { font-family: Bad }"
		),
	});
	assert.equal(problems.length, 4, problems.join('\n'));
	for (const problem of problems) {
		assert.match(problem, /not in local font cache/);
	}
});

test('every public page nav control is at least 24px tall without growing the header (#4100)', async () => {
	const siteDir = join(REPO_ROOT, 'site');
	const sitemap = sitemapUrls(readFileSync(join(siteDir, 'sitemap.xml'), 'utf8'));
	const { pages, problems: populationProblems } = widthPages({
		siteDir,
		tracked: trackedPages(REPO_ROOT),
		sitemap,
	});
	assert.deepEqual(populationProblems, []);
	assert.ok(pages.length > 0);

	// Breakpoints spanning every nav layout state: <=370 (home hides GitHub), 371-440 (home hides
	// GitHub icon), <=620 (58px nav), 621-850 (66px nav, primary links hidden), >850 (primary nav
	// links visible, 66px nav) and desktop.
	const widths = [320, 375, 620, 700, 851, 1440];
	const fontCache = loadFontCache();
	const siteServer = await startSiteServer(siteDir);
	const browser = await launchSiteBrowser();

	const problems = [];
	try {
		const checkAt = async (width, scheme) => {
			const expectedNavHeight = width <= 620 ? 58 : 66;
			const context = await browser.newContext({
				viewport: { width, height: 900 },
				isMobile: width <= 620,
				hasTouch: width <= 620,
				colorScheme: scheme,
			});
			const found = [];
			try {
				for (const pagePath of pages) {
					const tab = await context.newPage();
					const faults = [];
					await attachSiteTabGuards(tab, {
						siteUrl: siteServer.url,
						fontCache,
						faults,
					});
					try {
						const url = `${siteServer.url}${servedPath(pagePath)}`;
						const response = await tab.goto(url, { waitUntil: 'load', timeout: 30_000 });
						if (response?.status() !== 200 || response.url() !== url) {
							found.push(
								`site/${pagePath} at ${width}px, ${scheme}: status ${response?.status()} at ${response?.url()}`
							);
							continue;
						}
						const unloaded = await tab.evaluate(() =>
							document.fonts.ready.then(() =>
								[...document.fonts].filter((f) => f.status === 'error').map((f) => f.family)
							)
						);
						for (const family of new Set(unloaded)) faults.push(`font ${family} failed`);
						if (faults.length) {
							found.push(`site/${pagePath} at ${width}px, ${scheme}: ${faults.join('; ')}`);
							continue;
						}
						const nav = await tab.evaluate(() => {
							const header = document.querySelector('header.manifesto-nav');
							if (!header) return null;
							const controls = [...header.querySelectorAll('a, button')]
								.filter((el) => el.checkVisibility({ visibilityProperty: true }))
								.map((el) => {
									const box = el.getBoundingClientRect();
									const label = (el.textContent || el.getAttribute('aria-label') || '')
										.trim()
										.replace(/\s+/g, ' ');
									return {
										isGithub: el.classList.contains('github-link'),
										selector: el.className
											? `${el.localName}.${[...el.classList].join('.')}`
											: el.localName,
										label,
										width: Number(box.width.toFixed(2)),
										height: Number(box.height.toFixed(2)),
									};
								});
							return {
								height: Number(header.getBoundingClientRect().height.toFixed(2)),
								controls,
							};
						});
						const at = `site/${pagePath} at ${width}px, ${scheme}`;
						if (!nav) {
							found.push(`${at}: missing header.manifesto-nav`);
							continue;
						}
						if (Math.abs(nav.height - expectedNavHeight) > 0.5) {
							found.push(
								`${at}: header height is ${nav.height}px (expected ${expectedNavHeight}px)`
							);
						}
						if (nav.controls.length < 3) {
							found.push(
								`${at}: expected at least 3 visible nav controls, got ${nav.controls.length}`
							);
						}
						const expectGithub = !(pagePath === 'index.html' && width <= 370);
						if (expectGithub && !nav.controls.some((c) => c.isGithub)) {
							found.push(`${at}: .github-link is not visible`);
						}
						for (const control of nav.controls) {
							if (control.height < 24 || control.width < 24) {
								found.push(
									`${at}: ${control.selector} ("${control.label}") is ${control.width}x${control.height}px (minimum 24x24px)`
								);
							}
						}
					} finally {
						await tab.close();
					}
				}
			} finally {
				await context.close();
			}
			return found;
		};
		const results = await Promise.all(
			widths.flatMap((width) => SCHEMES.map((scheme) => checkAt(width, scheme)))
		);
		problems.push(...results.flat());
	} finally {
		await browser.close();
		await new Promise((closed) => siteServer.server.close(() => closed()));
	}
	assert.deepEqual(problems, [], problems.join('\n'));
});
