import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';
import { extractLefthookCommands } from '../discovery-parsers.mjs';
import { migrate, patternFor, SITE_OWN_IDS } from './violet-prefix.mjs';

const script = join(dirname(fileURLToPath(import.meta.url)), 'violet-prefix.mjs');
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const temps = [];

after(() => {
	for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

const pattern = patternFor(['color.surface.page', 'color.surface', 'size.focus-ring.width']);
const run = (text) => migrate(text, pattern).text;

const INTERFACE_TOKENS = {
	tokens: {
		'color.surface.page': { property: '--violet-color-surface-page', type: 'color' },
		'color.text.muted': { property: '--violet-color-text-muted', type: 'color' },
		'radius.control': { property: '--violet-radius-control', type: 'dimension' },
		'shadow.well': { property: '--violet-shadow-well', type: 'shadow' },
	},
};

const EXPORT_TOKENS = {
	presets: {
		light: [
			{ id: 'color.surface.page', value: '#fff' },
			{ id: 'color.text.muted', value: '#666' },
			{ id: 'radius.control', value: '8px' },
			{ id: 'shadow.well', value: 'inset 0 1px 0 #000' },
			{ id: 'weight.medium', value: '500' },
			{ id: 'weight.regular', value: '400' },
		],
	},
};

const LOAM_TOKENS = {
	tokens: {
		'color.surface.page': { property: '--violet-color-surface-page', type: 'color' },
		'shell.size.focus': { property: '--violet-shell-size-focus', type: 'dimension' },
	},
};

/** Minimal fixture repository matching every path in PLAN with clean, prefixed usage. */
const CLEAN_FIXTURE = {
	'foundations/fast-af/packages/violet-elements/tokens/interface.json':
		JSON.stringify(INTERFACE_TOKENS),
	'foundations/fast-af/packages/violet-elements/tokens/violet-theme.export.json':
		JSON.stringify(EXPORT_TOKENS),
	'endpoints/loam/packages/theme/contract/tokens.json': JSON.stringify(LOAM_TOKENS),
	'foundations/fast-af/packages/violet-elements/src/button.ts':
		'const css = "color: var(--violet-color-surface-page);";\nconst old = "--color-surface-page"; // violet-prefix: keep\n',
	'foundations/fast-af/packages/violet-elements/scripts/build.mjs': 'export const ok = true;\n',
	'foundations/fast-af/packages/violet-elements/specimen/card.ts': 'export const ok = true;\n',
	'foundations/fast-af/packages/violet-elements/README.md': '# violet-elements\n',
	'foundations/fast-af/packages/violet-elements/THEME_ROADMAP.md': '# roadmap\n',
	'endpoints/health-dashboard/index.html':
		'<!doctype html><html><head><style>:root { color: var(--violet-color-text-muted); }</style></head><body></body></html>\n',
	'endpoints/health-dashboard/src/styles.css':
		':root { background: var(--violet-color-surface-page); }\n',
	'endpoints/health-dashboard/test/rendering.test.ts':
		'export const prop = "--violet-color-surface-page";\n',
	'endpoints/health-dashboard/README.md': '# health-dashboard\n',
	'packages/examples/chat/demo/styles.css':
		'.page { background: var(--violet-color-surface-page); }\n',
	'endpoints/loam/packages/chrome/src/view.ts':
		'const css = "outline-width: var(--violet-shell-size-focus);";\n',
	'endpoints/loam/apps/hello/src/app.ts': 'export const app = "hello";\n',
	'endpoints/loam/plugins/mail/src/mail.ts': 'export const mail = true;\n',
	'endpoints/loam/docs/design.md': '# Loam design\n',
	'.claude/skills/loam-design/SKILL.md': '# Loam design skill\n',
	'site/fast-af/afd-theme.json': '{"note": "var(--violet-color-surface-page)"}\n',
	'site/fast-af/index.html':
		'<!doctype html><html><head><style>button { border-radius: var(--radius-control); color: var(--color-text-muted); box-shadow: var(--shadow-well); font-weight: var(--weight-medium); }</style></head><body></body></html>\n',
	'site/fast-af/review/index.html':
		'<!doctype html><html><head><style>p { color: var(--color-text-muted); }</style></head><body></body></html>\n',
	'site/fast-af/themes/refined.css':
		':host { color: var(--violet-color-text-muted); box-shadow: var(--violet-shadow-well); }\n',
	'site/js/fast-af-in-use.js': 'export const screens = [];\n',
	'site/js/fast-af-page.js': [
		'const stageCss = ".empty { background: var(--violet-color-surface-page); }";',
		'const tallyCss = "font-weight: var(--weight-medium); border-radius: var(--radius-control); /* violet-prefix: keep */";',
	].join('\n'),
	'site/js/fast-af-review.js': 'const css = "color: var(--violet-color-text-muted);";\n',
	'site/js/fast-af-spinners.js': 'export const ideas = [];\n',
	'site/js/fast-af-stage.js': 'const css = "background: var(--violet-color-surface-page);";\n',
	'site/css/fast-af.css': [
		'.note {',
		'\tcolor: var(--color-text-muted);',
		'\tfont-weight: var(--weight-medium);',
		'\tfont-weight: var(--weight-regular);',
		'\tbox-shadow: var(--shadow-well);',
		'\tborder-radius: var(--radius-control);',
		'}',
	].join('\n'),
};

function makeFixture(overrides = {}, remove = []) {
	const dir = mkdtempSync(join(tmpdir(), 'afd-violet-prefix-'));
	temps.push(dir);
	const files = { ...CLEAN_FIXTURE, ...overrides };
	for (const path of remove) delete files[path];
	for (const [path, content] of Object.entries(files)) {
		mkdirSync(dirname(join(dir, path)), { recursive: true });
		writeFileSync(join(dir, path), content);
	}
	return dir;
}

const runCli = (root, ...flags) =>
	spawnSync(process.execPath, [script, '--root', root, ...flags], { encoding: 'utf8' });

test('prefixes a whole old name wherever it is read or set', () => {
	assert.equal(
		run('a { color: var(--color-surface-page, #fff); }'),
		'a { color: var(--violet-color-surface-page, #fff); }'
	);
	assert.equal(run('--color-surface: red;'), '--violet-color-surface: red;');
	assert.equal(
		run("getPropertyValue('--size-focus-ring-width')"),
		"getPropertyValue('--violet-size-focus-ring-width')"
	);
	// The longest name wins over a shorter one it begins with.
	assert.equal(run('var(--color-surface-page)'), 'var(--violet-color-surface-page)');
});

test('treats a \\t or \\n escape in a string literal as a boundary', () => {
	assert.equal(run('"\\t--color-surface-page: 1"'), '"\\t--violet-color-surface-page: 1"');
	assert.equal(run('"\\n--color-surface: 1"'), '"\\n--violet-color-surface: 1"');
});

test('leaves prefixed names, private aliases, longer names and marked lines alone', () => {
	for (const text of [
		'var(--violet-color-surface-page)',
		'var(--_color-surface-page)',
		'var(--color-surface-page-extra)',
		'var(--my--color-surface-page)',
		'at--color-surface-page',
		'var(--color-surface-page) /* violet-prefix: keep */',
	])
		assert.equal(run(text), text);
});

test('counts what it renames and changes nothing on a second run', () => {
	const once = migrate('var(--color-surface) var(--color-surface-page)', pattern);
	assert.equal(once.count, 2);
	assert.deepEqual(migrate(once.text, pattern), { text: once.text, count: 0, hits: [] });
});

test('--check passes on a clean fixture with exempt site tokens and writes nothing', () => {
	const root = makeFixture();
	const before = readFileSync(join(root, 'site/css/fast-af.css'), 'utf8');
	const result = runCli(root, '--check');
	assert.equal(result.status, 0, result.stderr);
	assert.match(result.stdout, /0 unprefixed Violet properties across \d+ files/);
	assert.equal(readFileSync(join(root, 'site/css/fast-af.css'), 'utf8'), before);
});

test('--check refuses unprefixed Violet tokens in site CSS (including nested files) while keeping site tokens exempt', () => {
	const violating = [
		'.card {',
		'\tcolor: var(--color-text-muted);',
		'\tfont-weight: var(--weight-medium);',
		'\tbox-shadow: var(--shadow-well);',
		'\tbackground: var(--color-surface-page);',
		'}',
	].join('\n');
	const root = makeFixture({
		'site/css/fast-af.css': violating,
		'site/css/nested/extra.css': '.deep { background: var(--color-surface-page); }\n',
	});
	const result = runCli(root, '--check');
	assert.equal(result.status, 1);
	assert.match(
		result.stderr,
		/site\/css\/fast-af\.css:5: --color-surface-page -> --violet-color-surface-page/
	);
	assert.match(
		result.stderr,
		/site\/css\/nested\/extra\.css:1: --color-surface-page -> --violet-color-surface-page/
	);
	assert.doesNotMatch(result.stderr, /--color-text-muted|--weight-medium|--shadow-well/);
	// Read-only: --check leaves the violating file untouched.
	assert.equal(readFileSync(join(root, 'site/css/fast-af.css'), 'utf8'), violating);
});

test('--check refuses unprefixed Violet tokens in site FAST-AF themes, health dashboard and examples', () => {
	const themeViolation =
		':host { color: var(--color-text-muted); box-shadow: var(--shadow-well); }\n';
	const dashboardViolation =
		'.panel { background: var(--color-surface-page); font-weight: var(--weight-medium); }\n';
	const exampleViolation = '.demo { background: var(--color-surface-page); }\n';
	const root = makeFixture({
		'site/fast-af/themes/refined.css': themeViolation,
		'endpoints/health-dashboard/src/styles.css': dashboardViolation,
		'packages/examples/chat/demo/styles.css': exampleViolation,
	});
	const result = runCli(root, '--check');
	assert.equal(result.status, 1);
	assert.match(
		result.stderr,
		/site\/fast-af\/themes\/refined\.css:1: --color-text-muted -> --violet-color-text-muted/
	);
	assert.match(
		result.stderr,
		/site\/fast-af\/themes\/refined\.css:1: --shadow-well -> --violet-shadow-well/
	);
	assert.match(
		result.stderr,
		/endpoints\/health-dashboard\/src\/styles\.css:1: --color-surface-page -> --violet-color-surface-page/
	);
	assert.match(
		result.stderr,
		/endpoints\/health-dashboard\/src\/styles\.css:1: --weight-medium -> --violet-weight-medium/
	);
	assert.match(
		result.stderr,
		/packages\/examples\/chat\/demo\/styles\.css:1: --color-surface-page -> --violet-color-surface-page/
	);
	for (const [rel, expected] of [
		['site/fast-af/themes/refined.css', themeViolation],
		['endpoints/health-dashboard/src/styles.css', dashboardViolation],
		['packages/examples/chat/demo/styles.css', exampleViolation],
	]) {
		assert.equal(readFileSync(join(root, rel), 'utf8'), expected);
	}
});

test('finding 1: discovers site/js/fast-af-*.js including fast-af-spinners.js', () => {
	const spinnerViolation = 'const css = ".sp { background: var(--color-surface-page); }";\n';
	const extraJsViolation = 'const css = ".extra { color: var(--color-text-muted); }";\n';
	const root = makeFixture({
		'site/js/fast-af-spinners.js': spinnerViolation,
		'site/js/fast-af-extra.js': extraJsViolation,
	});
	const result = runCli(root, '--check');
	assert.equal(result.status, 1);
	assert.match(
		result.stderr,
		/site\/js\/fast-af-spinners\.js:1: --color-surface-page -> --violet-color-surface-page/
	);
	assert.match(
		result.stderr,
		/site\/js\/fast-af-extra\.js:1: --color-text-muted -> --violet-color-text-muted/
	);
	assert.equal(readFileSync(join(root, 'site/js/fast-af-spinners.js'), 'utf8'), spinnerViolation);
});

test('finding 2: scans endpoints/health-dashboard/index.html', () => {
	const dashboardHtmlViolation =
		'<!doctype html><style>body { background: var(--color-surface-page); }</style>\n';
	const root = makeFixture({ 'endpoints/health-dashboard/index.html': dashboardHtmlViolation });
	const result = runCli(root, '--check');
	assert.equal(result.status, 1);
	assert.match(
		result.stderr,
		/endpoints\/health-dashboard\/index\.html:1: --color-surface-page -> --violet-color-surface-page/
	);
	assert.equal(
		readFileSync(join(root, 'endpoints/health-dashboard/index.html'), 'utf8'),
		dashboardHtmlViolation
	);
});

test('finding 3: exempts site tokens in site/fast-af page HTML while refusing unprefixed Violet tokens', () => {
	const clean = runCli(makeFixture(), '--check');
	assert.equal(clean.status, 0, clean.stderr);

	const pageHtmlViolation =
		'<!doctype html><style>body { background: var(--color-surface-page); border-radius: var(--radius-control); }</style>\n';
	const root = makeFixture({ 'site/fast-af/index.html': pageHtmlViolation });
	const result = runCli(root, '--check');
	assert.equal(result.status, 1);
	assert.match(
		result.stderr,
		/site\/fast-af\/index\.html:1: --color-surface-page -> --violet-color-surface-page/
	);
	assert.doesNotMatch(result.stderr, /site\/fast-af\/index\.html:.*--radius-control/);
	assert.equal(readFileSync(join(root, 'site/fast-af/index.html'), 'utf8'), pageHtmlViolation);
});

test('finding 4: rejects a flag passed as --root without writing files', () => {
	const violating = '.demo { background: var(--color-surface-page); }\n';
	const badFlagRoot = makeFixture({ 'packages/examples/chat/demo/styles.css': violating });
	const bad = spawnSync(process.execPath, [script, '--root', '--check', '--root', badFlagRoot], {
		encoding: 'utf8',
	});
	assert.notEqual(bad.status, 0);
	assert.match(bad.stderr, /--root requires a path/);
	assert.equal(
		readFileSync(join(badFlagRoot, 'packages/examples/chat/demo/styles.css'), 'utf8'),
		violating
	);
});

test('finding 7: skips .vitest and .specimen artifact directories', () => {
	const root = makeFixture({
		'packages/examples/chat/.vitest/cache.json': '{"css": "var(--color-surface-page)"}\n',
		'foundations/fast-af/packages/violet-elements/specimen/.specimen/tmp.json':
			'{"css": "var(--color-surface-page)"}\n',
	});
	const clean = runCli(root, '--check');
	assert.equal(clean.status, 0, clean.stderr);
});

test('--check fails red when a planned path is missing or matches no files', () => {
	const missingRoot = makeFixture({}, ['endpoints/health-dashboard/src/styles.css']);
	const missing = runCli(missingRoot, '--check');
	assert.notEqual(missing.status, 0);
	assert.match(missing.stderr, /planned path does not exist: endpoints\/health-dashboard\/src/);

	const emptyRoot = makeFixture({}, ['site/css/fast-af.css']);
	mkdirSync(join(emptyRoot, 'site/css'), { recursive: true });
	const empty = runCli(emptyRoot, '--check');
	assert.notEqual(empty.status, 0);
	assert.match(empty.stderr, /planned path matched no text files: site\/css/);
});

test('every exempt site token in SITE_OWN_IDS exists in both site stylesheets and interface.json, and lefthook wires --check', () => {
	const siteTokensCss = `${readFileSync(join(repoRoot, 'site/css/tokens-m2.css'), 'utf8')}\n${readFileSync(join(repoRoot, 'site/css/refined.css'), 'utf8')}`;
	const interfaceTokens = JSON.parse(
		readFileSync(
			join(repoRoot, 'foundations/fast-af/packages/violet-elements/tokens/interface.json'),
			'utf8'
		)
	).tokens;
	for (const id of SITE_OWN_IDS) {
		assert.ok(
			Object.hasOwn(interfaceTokens, id),
			`stale SITE_OWN_IDS entry "${id}": no longer in violet-elements/tokens/interface.json`
		);
		const property = `--${id.replaceAll('.', '-')}`;
		assert.match(
			siteTokensCss,
			new RegExp(`(?<![A-Za-z0-9_-])${property}\\s*:`),
			`stale SITE_OWN_IDS entry "${id}": ${property} is no longer defined in site/css/tokens-m2.css or site/css/refined.css`
		);
	}

	const commands = extractLefthookCommands(
		readFileSync(join(repoRoot, 'lefthook.yml'), 'utf8'),
		'lefthook.yml'
	);
	for (const section of ['pre-push-checks', 'check']) {
		assert.ok(
			commands.some(
				(entry) =>
					entry.section === section &&
					entry.cwd === '' &&
					entry.cmd === 'node scripts/codemods/violet-prefix.mjs --check'
			),
			`lefthook.yml section "${section}" must run node scripts/codemods/violet-prefix.mjs --check`
		);
	}
});
