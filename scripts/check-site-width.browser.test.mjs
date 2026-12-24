/**
 * scripts/check-site-width.mjs in Chromium (#4099): fixture sites served and measured as the real
 * one is, plus what the real site/ has to do in a browser: its nav targets and header height
 * (#4100), its section addresses, and its working screens with and without scripts. site.yml runs
 * this before the width check; it needs Specimen's Playwright Chromium
 * (`pnpm -F @lushly-dev/specimen exec playwright install chromium`).
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';
import { SECTION_ALIASES } from '../site/js/runtime.js';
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

/** The real site/ in a browser, on a phone unless told otherwise. */
async function openSite(t, options = {}) {
	const server = await startSiteServer(join(REPO_ROOT, 'site'));
	const browser = await launchSiteBrowser();
	t.after(async () => {
		await browser.close();
		await new Promise((closed) => server.server.close(() => closed()));
	});
	const context = await browser.newContext({
		viewport: { width: 390, height: 844 },
		reducedMotion: 'reduce',
		...options,
	});
	const fontCache = loadFontCache();
	return async (path, prepare = () => {}) => {
		const tab = await context.newPage();
		const faults = [];
		tab.on('pageerror', (error) => faults.push(error.message));
		await attachSiteTabGuards(tab, { siteUrl: server.url, fontCache, faults });
		await prepare(tab);
		await tab.goto(`${server.url}${path}`, { waitUntil: 'load' });
		return { tab, faults };
	};
}

test('an older section address reaches its section and stays there while the page loads', async (t) => {
	const open = await openSite(t);
	const slowly = (tab) =>
		tab.route('**/data/agent-test.json', async (route) => {
			await new Promise((resolve) => setTimeout(resolve, 800));
			await route.continue();
		});
	const addresses = [
		...Object.entries(SECTION_ALIASES).map(([old, section]) => ['/', old, section]),
		...[
			['/design/', ['control', 'patterns', 'role', 'family']],
			['/design/violet/', ['difference']],
			['/design/umbel/', ['line']],
			['/design/specimen/', ['idea', 'line', 'proof', 'stories']],
		].flatMap(([page, names]) => names.map((name) => [page, name, name])),
	];
	const missed = await Promise.all(
		addresses.map(async ([page, old, section]) => {
			const { tab, faults } = await open(`${page}#${old}`, slowly);
			await tab.waitForTimeout(1500);
			const top = await tab.evaluate(
				(id) => Math.round(document.getElementById(id)?.getBoundingClientRect().top ?? Number.NaN),
				section
			);
			// Under the header, with the section's own padding above its words.
			const reached = top >= 0 && top <= 160 && faults.length === 0;
			return reached ? [] : [`${page}#${old}: #${section} is at ${top}px ${faults.join('; ')}`];
		})
	);
	assert.deepEqual(missed.flat(), []);
});

test('an address that names nothing leaves the home page working', async (t) => {
	const open = await openSite(t);
	const { tab, faults } = await open('/#constructor');
	assert.equal(await tab.evaluate(() => typeof window.afd), 'object');
	assert.deepEqual(faults, []);
});

test('the four moments at the shop say what happened to the person and the agent', async (t) => {
	const open = await openSite(t, { viewport: { width: 320, height: 568 } });
	const { tab, faults } = await open('/design/');
	const answers = [
		['done', 'Cancel the refund', 'Cancelled the $240 refund'],
		['approve', 'Approve the refund', 'refund-cancel { "id": "ref-1" }'],
		['approve', 'Refuse it', 'refund-create needs approval before it runs'],
		['late', 'Give $18 in store credit', '"amount": 18'],
	];
	for (const [moment, answer, expected] of answers) {
		const article = tab.locator(`[data-moment="${moment}"]`);
		const reads = article.locator('.moment-reads');
		const press = async (name) => {
			await article.getByRole('button', { name }).press('Enter');
			await tab.waitForTimeout(100);
		};
		const focused = (name) =>
			article.getByRole('button', { name }).evaluate((button) => {
				const { top, bottom } = button.getBoundingClientRect();
				return button.matches(':focus') && top >= 0 && bottom <= window.innerHeight;
			});
		await article.getByRole('button', { name: answer }).waitFor();
		const before = await reads.innerText();
		await press(answer);
		assert.ok(
			(await reads.innerText()).includes(expected),
			`${answer}: ${await reads.innerText()}`
		);
		assert.ok(await focused('Start again'), `after "${answer}" the focus is not on Start again`);
		await press('Start again');
		assert.equal(await reads.innerText(), before);
		const [first] = answers.find(([name]) => name === moment).slice(1);
		assert.ok(await focused(first), `after starting again the focus is not on "${first}"`);
	}
	assert.equal(await tab.locator('[data-moment="history"] .entries li').count(), 3);
	assert.deepEqual(faults, []);
});

test('without scripts the pages show every screen, and no button that does nothing', async (t) => {
	const open = await openSite(t, { javaScriptEnabled: false });
	const [{ tab: design }, { tab: home }] = await Promise.all([open('/design/'), open('/')]);
	const pictures = design.locator('[data-desk] img, .moment-screen img, [data-look] img');
	assert.equal(await pictures.count(), 9);
	for (const picture of await pictures.all()) {
		await picture.scrollIntoViewIfNeeded();
		await picture.evaluate((image) => image.decode());
		assert.ok(await picture.getAttribute('alt'));
	}
	assert.equal(await home.locator('[data-way-list] li').filter({ visible: true }).count(), 6);
	assert.equal(await home.locator('[data-test-play]').isVisible(), false);
});

test('the recorded runs play from the start and end as the page shows them', async (t) => {
	const open = await openSite(t);
	const { tab, faults } = await open('/');
	const runs = tab.locator('[data-two-ways]');
	const ended = await runs.innerText();
	const { height } = await runs.boundingBox();
	await runs.getByRole('button', { name: 'Play both runs' }).click();
	await runs.locator('[data-coming]').first().waitFor({ state: 'attached' });
	assert.equal((await runs.boundingBox()).height, height);
	await runs.getByRole('button', { name: 'Skip to the end' }).click();
	assert.equal(await runs.innerText(), ended);
	assert.deepEqual(faults, []);
});

test('the tool pages copy a line, and say so when the clipboard refuses', async (t) => {
	const open = await openSite(t);
	const clipboard = (refuses) => (tab) =>
		tab.addInitScript((refused) => {
			window.copied = [];
			const writeText = async (text) => {
				if (refused) throw new Error('refused');
				window.copied.push(text);
			};
			Object.defineProperty(navigator, 'clipboard', { value: { writeText } });
		}, refuses);
	// Violet's page sets no ready mark: its buttons work before it first waits for anything.
	const pages = { botcore: 'botcore', 'fast-af': 'fastAf', specimen: 'specimen', umbel: 'umbel' };
	const checkPage = async (name, refuses) => {
		const { tab, faults } = await open(`/${name}/`, clipboard(refuses));
		if (pages[name])
			await tab.waitForFunction(
				(mark) => document.documentElement.dataset[mark] === 'ready',
				pages[name]
			);
		const seen = await tab.evaluate(async () => {
			const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
			const line = (button) => button.parentElement.querySelector('code').textContent;
			const status = document.querySelector('[data-copy-status]');
			const inline = document.querySelector('[data-copy-inline]');
			const lines = [line(inline)];
			inline.click();
			await settle();
			const said = [inline.textContent];
			for (const button of document.querySelectorAll('[data-copy]')) {
				lines.push(line(button));
				status.textContent = '';
				button.click();
				await settle();
				said.push(status.textContent);
			}
			return { lines, said, copied: window.copied };
		});
		await tab.waitForFunction(
			() => document.querySelector('[data-copy-inline]').textContent === 'Copy'
		);
		assert.ok(seen.lines.length > 2, `/${name}/ has ${seen.lines.length} lines to copy`);
		assert.deepEqual(seen.copied, refuses ? [] : seen.lines, `/${name}/`);
		const [inline, ...others] = seen.said;
		assert.equal(inline, refuses ? 'Select to copy' : 'Copied', `/${name}/`);
		assert.deepEqual(
			[...new Set(others)],
			[refuses ? 'Clipboard unavailable. Select the command to copy it.' : 'Copied to clipboard.'],
			`/${name}/`
		);
		assert.deepEqual(faults, [], `/${name}/`);
	};
	await Promise.all(
		[...Object.keys(pages), 'violet'].flatMap((name) => [
			checkPage(name, false),
			checkPage(name, true),
		])
	);
});
