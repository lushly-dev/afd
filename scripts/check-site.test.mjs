import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { after } from 'node:test';
import { missingQuotes, recordedValues, stampPage } from './build-site-agent-test.mjs';
import { checkSite, isIndexable, noindex, pageUrl } from './check-site.mjs';

const temps = [];
after(() => {
	for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

/** A site folder holding `files` ({ path: content }). */
function site(files) {
	const dir = mkdtempSync(join(tmpdir(), 'afd-site-'));
	temps.push(dir);
	for (const [path, content] of Object.entries(files)) {
		mkdirSync(dirname(join(dir, path)), { recursive: true });
		writeFileSync(join(dir, path), content);
	}
	return dir;
}

const page = (body = '', head = '') =>
	`<!doctype html><html><head>${head}</head><body>${body}</body></html>`;
const sitemap = (...urls) =>
	`<?xml version="1.0"?><urlset>${urls.map((u) => `<url><loc>${u}</loc></url>`).join('')}</urlset>`;
const complete = {
	'index.html': page('<span data-conformance-cases>50</span> cases'),
	'tool/index.html': page(),
	'hidden/index.html': page('', '<meta name="robots" content="noindex">'),
	'old.html': page('', '<script>location.replace("./")</script>'),
	'404.html': page(),
	'llms.txt': 'a 50-case conformance suite runs in CI',
	'robots.txt': 'User-agent: *\nAllow: /\nSitemap: https://afd.dev/sitemap.xml\n',
	'sitemap.xml': sitemap('https://afd.dev/', 'https://afd.dev/tool/'),
	'specimen/pack/data/bench/components/change-bar.json': '{"tag":"change-bar","radius":12}\n',
	'specimen/pack/rules/bench.json': '{"rules":["change-bar.not-disabled"]}\n',
	'umbel/pack/data/bench/components/change-bar.json': '{"tag":"change-bar","radius":12}\n',
	'umbel/pack/data/bench/library.json': '{"library":"bench"}\n',
	'umbel/pack/pack.toml': 'pack_version = 1\n',
	'umbel/pack/rules/bench.json': '{"rules":["change-bar.not-disabled"]}\n',
};

test('a site that agrees with the repository has no problems', () => {
	assert.deepEqual(checkSite({ siteDir: site(complete), caseCount: 50 }), []);
});

test('a stale conformance count on a page or in llms.txt is refused', () => {
	const problems = checkSite({ siteDir: site(complete), caseCount: 51 });
	assert.equal(problems.length, 2);
	assert.match(problems[0], /index\.html.*says "50".*51 cases/);
	assert.match(problems[1], /llms\.txt.*50-case.*51 cases/);
});

test('a conformance count without its marker is refused, not passed', () => {
	const problems = checkSite({
		siteDir: site({
			...complete,
			'index.html': page('50 cases'),
			'llms.txt': 'a conformance suite of fifty cases',
		}),
		caseCount: 50,
	});
	assert.equal(problems.length, 2);
	assert.match(problems[0], /no data-conformance-cases element/);
	assert.match(problems[1], /llms\.txt: no "N-case conformance suite"/);
});

test('a measured number must be the one the recorded test holds', () => {
	const way = { runs: 3, correct: 3, calls: 5, chars: 4000, seconds: 11, tokens: 9000, cost: 0.05 };
	const data = { settings: { model: 'A model', browser: { ...way, calls: 18 }, commands: way } };
	const html = stampPage(
		page(
			`<span data-conformance-cases>50</span><b data-measured="settings.commands.calls"></b>
<!-- generated:agent-test:start -->
<!-- generated:agent-test:end -->`
		),
		data
	);
	const check = (files) => checkSite({ siteDir: site({ ...complete, ...files }), caseCount: 50 });
	const recorded = { 'data/agent-test.json': JSON.stringify(data) };

	assert.deepEqual(check({ 'index.html': html, ...recorded }), []);

	const [edited, ...rest] = check({ 'index.html': html.replace('>5</b>', '>2</b>'), ...recorded });
	assert.deepEqual(rest, []);
	assert.match(edited, /measured number differs.*build-site-agent-test\.mjs/);

	assert.match(check({ 'index.html': html })[0], /agent-test\.json is missing/);
});

test('the recorded data must be what the reports say', () => {
	const files = {
		...complete,
		'index.html': page(
			'<span data-conformance-cases>50</span><b data-measured="refund.runs">20</b>'
		),
	};
	const check = (data, reported) =>
		checkSite({
			siteDir: site({ ...files, 'data/agent-test.json': JSON.stringify(data) }),
			caseCount: 50,
			reported,
		});
	const stale = check({ refund: { runs: 20 }, replay: {} }, { refund: { runs: 19 } });
	assert.match(stale[0], /agent-test\.json differs from the committed reports/);
});

test('README.md must quote the shop word for word', () => {
	const values = recordedValues();
	const { suggestion } = values.refunds.late;
	const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
	assert.deepEqual(missingQuotes(readme, values), []);
	assert.deepEqual(missingQuotes(readme.replaceAll(suggestion, 'Offer credit'), values), [
		suggestion,
	]);
});

test('the sitemap must list every indexable page and nothing else', () => {
	const problems = checkSite({
		siteDir: site({
			...complete,
			'sitemap.xml': sitemap('https://afd.dev/', 'https://afd.dev/hidden/'),
		}),
		caseCount: 50,
	});
	assert.deepEqual(problems, [
		'site/sitemap.xml: add https://afd.dev/tool/, an indexable page.',
		'site/sitemap.xml: remove https://afd.dev/hidden/; it is not an indexable page (missing, noindex or a redirect).',
	]);
});

test('robots.txt, sitemap.xml and 404.html must exist', () => {
	const { 'robots.txt': _r, 'sitemap.xml': _s, '404.html': _n, ...rest } = complete;
	const problems = checkSite({ siteDir: site(rest), caseCount: 50 });
	assert.deepEqual(problems, [
		'site/sitemap.xml is missing.',
		'site/robots.txt is missing.',
		'site/404.html is missing.',
	]);
});

test('robots.txt must name the sitemap', () => {
	const problems = checkSite({
		siteDir: site({ ...complete, 'robots.txt': 'User-agent: *\n' }),
		caseCount: 50,
	});
	assert.deepEqual(problems, [
		'site/robots.txt: add the line "Sitemap: https://afd.dev/sitemap.xml".',
	]);
});

test('pages map to the URLs GitHub Pages serves', () => {
	assert.equal(pageUrl('index.html'), 'https://afd.dev/');
	assert.equal(pageUrl('violet/index.html'), 'https://afd.dev/violet/');
	assert.equal(pageUrl('styleguide.html'), 'https://afd.dev/styleguide.html');
	assert.equal(isIndexable('404.html', page()), false);
	assert.equal(
		isIndexable('a.html', page('', '<meta http-equiv="refresh" content="0; url=/">')),
		false
	);
	assert.equal(isIndexable('a.html', page('<script>location.replace("/")</script>')), true);
});

test('noindex reads the robots tag in any attribute order and quoting', () => {
	assert.ok(noindex('<meta name="robots" content="noindex">'));
	assert.ok(noindex(`<meta content='noindex, follow' name=robots>`));
	assert.ok(noindex('<META NAME="Robots" CONTENT="NOINDEX">'));
	assert.ok(!noindex('<meta name="description" content="noindex">'));
	assert.ok(!noindex('<meta name="robots" content="index, follow">'));
	assert.equal(isIndexable('a.html', page('', `<meta content="noindex" name="robots">`)), false);
});

test('umbel pack drift against specimen pack is refused byte for byte (#4851)', () => {
	const dir = site({
		...complete,
		'umbel/pack/data/bench/components/change-bar.json': '{"tag":"change-bar","radius":0}\n',
		// Same parsed JSON, differing only by its trailing newline, to enforce byte-for-byte parity.
		'umbel/pack/rules/bench.json': '{"rules":["change-bar.not-disabled"]}',
	});
	const problems = checkSite({ siteDir: dir, caseCount: 50 });
	assert.deepEqual(problems, [
		'site/umbel/pack/data/bench/components/change-bar.json differs from site/specimen/pack/data/bench/components/change-bar.json. Re-run node scripts/build-site-umbel.mjs.',
		'site/umbel/pack/rules/bench.json differs from site/specimen/pack/rules/bench.json. Re-run node scripts/build-site-umbel.mjs.',
	]);
});

test('missing, stale, or symlinked files in site/umbel/pack are refused (#4851)', () => {
	const { 'umbel/pack/rules/bench.json': _missingRule, ...withoutRule } = complete;
	const dir = site({
		...withoutRule,
		'umbel/pack/data/bench/components/old-bar.json': '{"tag":"old-bar"}\n',
	});
	mkdirSync(join(dir, 'umbel/pack/rules'), { recursive: true });
	symlinkSync(join(dir, 'specimen/pack/rules/bench.json'), join(dir, 'umbel/pack/rules/old.json'));
	assert.deepEqual(checkSite({ siteDir: dir, caseCount: 50 }), [
		'site/umbel/pack/rules/old.json is a symbolic link; pack entries must be regular files or directories. Re-run node scripts/build-site-umbel.mjs.',
		'site/umbel/pack/rules/bench.json is missing (present in site/specimen/pack/rules/bench.json). Re-run node scripts/build-site-umbel.mjs.',
		'site/umbel/pack/data/bench/components/old-bar.json is stale (not in site/specimen/pack). Re-run node scripts/build-site-umbel.mjs.',
	]);
});

test('missing pack directories or an empty specimen pack fail closed (#4851)', () => {
	const {
		'specimen/pack/data/bench/components/change-bar.json': _sc,
		'specimen/pack/rules/bench.json': _sr,
		'umbel/pack/data/bench/components/change-bar.json': _uc,
		'umbel/pack/rules/bench.json': _ur,
		'umbel/pack/data/bench/library.json': _ul,
		'umbel/pack/pack.toml': _ut,
		...withoutPacks
	} = complete;
	const emptySpecimen = site({
		...withoutPacks,
		'specimen/pack/.keep': '',
		'umbel/pack/pack.toml': 'pack_version = 1\n',
	});
	assert.deepEqual(checkSite({ siteDir: emptySpecimen, caseCount: 50 }), [
		'site/specimen/pack: no component or rule files found.',
	]);
	assert.deepEqual(checkSite({ siteDir: site(withoutPacks), caseCount: 50 }), [
		'site/specimen/pack is missing.',
		'site/umbel/pack is missing.',
	]);
});
