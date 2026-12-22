import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import {
	applyBlocks,
	checkInventory,
	checkLlmsLines,
	checkReadmeRows,
	checkRegistries,
	checkRepository,
	checkSitePages,
	checkSiteText,
	LADDER,
	renderBlocks,
	renderSiteMap,
	resolveMap,
	statusText,
	visibleText,
} from './maturity.mjs';

const unit = (id, overrides = {}) => ({
	id,
	family: id,
	state: 'admitted',
	maturity: 'beta',
	routes: ['npm-main'],
	distributions: [],
	...overrides,
});

const inventory = (units, parts) => ({
	units,
	map: { groups: [{ id: 'g', label: 'Group', parts }] },
});

describe('the ladder', () => {
	it('has the five fixed words, most mature first', () => {
		assert.deepEqual(
			LADDER.map((word) => word.label),
			['Stable', 'Beta', 'Preview', 'In development', 'Internal']
		);
	});
});

describe('resolveMap', () => {
	it("gives a part the most mature of its units' words", () => {
		const { parts, errors } = resolveMap(
			inventory(
				[
					unit('a', { maturity: 'in-development', state: 'quarantined' }),
					unit('b', { maturity: 'preview' }),
				],
				[{ id: 'p', name: 'P', units: ['a', 'b'] }]
			)
		);
		assert.deepEqual(errors, []);
		assert.equal(parts[0].maturity, 'preview');
	});

	it('refuses an unknown word, a unit in two parts and a published unit off the map', () => {
		const { errors } = resolveMap(
			inventory(
				[
					unit('a', { maturity: 'alpha' }),
					unit('b'),
					unit('c'),
					unit('d', { maturity: 'internal' }),
				],
				[
					{ id: 'p', name: 'P', units: ['a', 'b'] },
					{ id: 'q', name: 'Q', families: ['b'] },
				]
			)
		);
		assert.ok(errors.some((error) => error.startsWith('a: maturity')));
		assert.ok(errors.some((error) => error.includes('b belongs to two map parts')));
		assert.ok(errors.some((error) => error.startsWith('c is in no map part')));
		assert.ok(
			!errors.some((error) => error.startsWith('d ')),
			'an internal unit may stay off the map'
		);
	});
});

describe('checkInventory', () => {
	/** A fixture repository with the given files; returns its root. */
	function fixture(files) {
		const root = mkdtempSync(join(tmpdir(), 'maturity-'));
		for (const [file, text] of Object.entries(files)) {
			mkdirSync(join(root, dirname(file)), { recursive: true });
			writeFileSync(join(root, file), text);
		}
		return root;
	}
	const npm = (dir) => [
		{ name: dir, registry: 'npm', format: 'npm', manifest: `${dir}/package.json` },
	];
	const pkg = (version) => JSON.stringify({ name: 'x', version });

	it('ties each word to the state, the npm tag and the version shape', () => {
		const root = fixture({
			'release/package.json': pkg('1.0.0'),
			'pre/package.json': pkg('1.0.0-preview.1'),
		});
		try {
			const errors = checkInventory(root, {
				units: [
					unit('quarantined-beta', { state: 'quarantined' }),
					unit('admitted-dev', { maturity: 'in-development' }),
					unit('held-beta', { state: 'held' }),
					unit('preview-on-latest', { maturity: 'preview', distributions: npm('release') }),
					unit('beta-on-a-tag', { distTag: 'next', distributions: npm('release') }),
					unit('beta-prerelease', { distributions: npm('pre') }),
					unit('beta-release', { distributions: npm('release') }),
					unit('missing', { distributions: npm('gone') }),
				],
			});
			const about = (id) => errors.filter((error) => error.startsWith(id));
			assert.match(about('quarantined-beta')[0], /"Beta" says published/);
			assert.match(about('admitted-dev')[0], /"In development" says not published/);
			assert.deepEqual(about('held-beta'), [], 'a held unit may be published or not yet');
			assert.match(about('preview-on-latest')[0], /publishes under the preview tag/);
			assert.ok(
				errors.some((error) => /release\/.*a Preview version is x\.y\.z-preview\.N/.test(error))
			);
			assert.match(about('beta-on-a-tag')[0], /a Beta npm unit publishes on the default tag/);
			assert.ok(errors.some((error) => /pre\/.*a Beta version has no prerelease/.test(error)));
			assert.deepEqual(about('beta-release'), []);
			assert.ok(
				errors.some((error) => error.startsWith('gone/package.json: the manifest is missing'))
			);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it('gives Stable only to a 1.0 or later release in every format, on a final contract', () => {
		const files = {
			'n/package.json': pkg('0.9.0'),
			'p/pyproject.toml':
				'[project]\nname = "p"\nversion = "0.13.0"\nclassifiers = ["Development Status :: 5 - Production/Stable"]\n',
			'r/Cargo.toml': '[package]\nname = "r"\nversion = "0.3.0"\n',
			'c/CMakeLists.txt': 'project(afd-cpp VERSION 0.3.0 LANGUAGES CXX)\n',
			'q/pyproject.toml':
				'[project]\nname = "q"\nversion = "1.0.0rc1"\nclassifiers = ["Development Status :: 5 - Production/Stable"]\n',
			'ok/package.json': pkg('2.0.0'),
		};
		const units = [
			unit('n', { maturity: 'stable', distributions: npm('n') }),
			unit('p', {
				maturity: 'stable',
				distributions: [
					{ name: 'p', registry: 'pypi', format: 'python', manifest: 'p/pyproject.toml' },
				],
			}),
			unit('r', {
				maturity: 'stable',
				distributions: [
					{ name: 'r', registry: 'crates', format: 'rust', manifest: 'r/Cargo.toml' },
				],
			}),
			unit('c', {
				maturity: 'stable',
				distributions: [
					{ name: 'c', registry: 'source', format: 'cpp', manifest: 'c/CMakeLists.txt' },
				],
			}),
			unit('q', {
				maturity: 'stable',
				distributions: [
					{ name: 'q', registry: 'pypi', format: 'python', manifest: 'q/pyproject.toml' },
				],
			}),
			unit('ok', { maturity: 'stable', distributions: npm('ok') }),
		];
		const final = fixture({ ...files, 'spec/VERSION': '1.0\n' });
		const candidate = fixture({ ...files, 'spec/VERSION': '1.0-rc\n' });
		try {
			const errors = checkInventory(final, { units });
			for (const dir of ['n', 'p', 'r', 'c', 'q'])
				assert.ok(
					errors.some((error) => error.startsWith(`${dir}/`) && /Stable needs a 1\.0/.test(error)),
					`${dir} is below 1.0`
				);
			assert.ok(
				!errors.some((error) => error.startsWith('ok')),
				'2.0.0 on a final contract is Stable'
			);
			assert.ok(
				checkInventory(candidate, { units }).some((error) =>
					error.startsWith('ok: Stable needs a final AFD contract')
				)
			);
		} finally {
			rmSync(final, { recursive: true, force: true });
			rmSync(candidate, { recursive: true, force: true });
		}
	});

	it('maps each word to one PyPI Development Status classifier', () => {
		const pyproject = (status) =>
			`[project]\nname = "x"\nversion = "0.1.0"\nclassifiers = [${status ? `"${status}"` : ''}]\n`;
		const root = fixture({
			'alpha/pyproject.toml': pyproject('Development Status :: 3 - Alpha'),
			'none/pyproject.toml': pyproject(''),
			'none-dev/pyproject.toml': pyproject(''),
		});
		try {
			const py = (dir) => [
				{ name: dir, registry: 'pypi', format: 'python', manifest: `${dir}/pyproject.toml` },
			];
			const errors = checkInventory(root, {
				units: [
					unit('beta-says-alpha', { routes: ['pypi'], distributions: py('alpha') }),
					unit('beta-says-nothing', { routes: ['pypi'], distributions: py('none') }),
					unit('dev-says-nothing', {
						state: 'quarantined',
						maturity: 'in-development',
						distributions: py('none-dev'),
					}),
				],
			});
			assert.equal(errors.filter((error) => error.startsWith('alpha/')).length, 1);
			assert.equal(errors.filter((error) => error.startsWith('none/')).length, 1);
			assert.ok(!errors.some((error) => error.startsWith('none-dev/')), 'unpublished may omit it');
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it('enforces -preview.N and names GitHub Releases and GHCR for github-release-oci preview units', () => {
		const root = fixture({
			'ok/Cargo.toml': '[package]\nname = "ok"\nversion = "0.1.0-preview.0"\npublish = false\n',
			'bad/Cargo.toml': '[package]\nname = "bad"\nversion = "0.1.0"\npublish = false\n',
		});
		try {
			const oci = (dir) => [
				{
					name: dir,
					registry: 'github-release-oci',
					format: 'rust',
					manifest: `${dir}/Cargo.toml`,
				},
			];
			const okUnit = unit('ok-oci', {
				maturity: 'preview',
				routes: ['github-release-oci'],
				distributions: oci('ok'),
			});
			const badUnit = unit('bad-oci', {
				maturity: 'preview',
				routes: ['github-release-oci'],
				distributions: oci('bad'),
			});
			const errors = checkInventory(root, { units: [okUnit, badUnit] });
			assert.ok(!errors.some((error) => error.startsWith('ok/')), errors.join('\n'));
			assert.ok(
				errors.some((error) => error.startsWith('bad/Cargo.toml') && /-preview\.N/.test(error)),
				errors.join('\n')
			);
			const map = resolveMap(
				inventory([okUnit], [{ id: 'umbel', name: 'Umbel', units: ['ok-oci'] }])
			);
			assert.equal(statusText(map.parts[0]), 'Preview, on GitHub Releases and GHCR');
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe('generated blocks', () => {
	const sample = inventory(
		[unit('a', { maturity: 'preview' }), unit('b'), unit('c')],
		[{ id: 'fast-af', name: 'FAST-AF', units: ['a'], standalone: true }]
	);
	// The two parts the design home lists.
	sample.map.groups.push({
		id: 'apps',
		label: 'Apps',
		parts: [
			{ id: 'umbel', name: 'Umbel', units: ['b'] },
			{ id: 'loam', name: 'Loam', units: ['c'] },
		],
	});
	const map = resolveMap(sample);

	it('render every part with its word and mark the standalone ones', () => {
		const blocks = renderBlocks(map);
		assert.match(blocks['README.md'].map, /fastaf\["FAST-AF<br\/><em>Preview<\/em>"\]/);
		assert.match(blocks['README.md'].map, /class fastaf standalone/);
		assert.match(blocks['README.md'].ladder, /\| \*\*Preview\*\* \| .* Now: FAST-AF\. \|/);
		assert.match(
			blocks['site/llms.txt'].map,
			/- Group: FAST-AF \(Preview\); each one's foundation packages depend on nothing in AFD/
		);
	});

	it('replace stale content and report missing, unknown or unmatched markers', () => {
		const marker = (name, edge) => `<!-- generated:maturity:${name}:${edge} -->`;
		const start = marker('map', 'start');
		const end = marker('map', 'end');
		const fresh = applyBlocks(`a\n${start}\nold\n${end}\nb`, { map: 'new' }, 'f');
		assert.deepEqual(fresh.errors, []);
		assert.equal(fresh.output, `a\n${start}\nnew\n${end}\nb`);
		assert.match(applyBlocks('a', { map: 'x' }, 'f').errors[0], /block is missing/);
		assert.match(
			applyBlocks(`${start}\nold`, { map: 'x' }, 'f').errors[0],
			/no matching end marker/
		);
		assert.match(applyBlocks(`${end}\n`, {}, 'f').errors[0], /an end marker without a start/);
		const unknown = `${marker('other', 'start')}\n${marker('other', 'end')}`;
		assert.match(applyBlocks(unknown, {}, 'f').errors[0], /unknown generated block: other/);
	});

	it("indent a block to its start marker's indentation", () => {
		const marker = (edge) => `<!-- generated:maturity:map:${edge} -->`;
		const text = `<div>\n\t\t${marker('start')}\n\t\t${marker('end')}\n</div>`;
		const { output, errors } = applyBlocks(text, { map: '<ul>\n\t<li>x</li>\n</ul>' }, 'f');
		assert.deepEqual(errors, []);
		assert.equal(
			output,
			`<div>\n\t\t${marker('start')}\n\t\t<ul>\n\t\t\t<li>x</li>\n\t\t</ul>\n\t\t${marker('end')}\n</div>`
		);
		assert.equal(applyBlocks(output, { map: '<ul>\n\t<li>x</li>\n</ul>' }, 'f').output, output);
	});
});

describe('the site map', () => {
	const DESIGN = { side: 'design', base: 'design/', group: 'h3', part: 'h4' };
	const npm = { registry: 'npm', name: '@x/a' };
	const map = resolveMap({
		units: [
			unit('a', { maturity: 'preview', distTag: 'preview', distributions: [npm] }),
			unit('b', { maturity: 'internal', state: 'quarantined' }),
		],
		map: {
			groups: [
				{
					id: 'design',
					label: 'Design <for> agents',
					parts: [
						{
							id: 'violet',
							name: 'Violet',
							path: 'foundations/violet',
							units: ['a'],
							standalone: true,
							summary: 'Tokens, with `code`.',
							site: {
								dev: { page: 'violet/', action: 'Open it' },
								design: { page: 'design/violet/', action: 'Try it' },
							},
						},
					],
				},
				{
					id: 'tools',
					label: 'Tools',
					parts: [
						{ id: 'alfred', name: 'Alfred', path: 'alfred', units: ['b'], summary: 'A bot.' },
					],
				},
			],
		},
	});

	it('states the word and where a published part installs from', () => {
		assert.equal(statusText(map.parts[0]), 'Preview, on npm');
		assert.equal(statusText(map.parts[1]), 'Internal');
	});

	it('draws every group and part, with labels the site check reads', () => {
		const dev = renderSiteMap(map, 'site/index.html');
		assert.match(dev, /<h3 class="family-group-name">Design &lt;for&gt; agents<\/h3>/);
		assert.match(dev, /<h4 class="family-name">Violet<\/h4>/);
		assert.match(dev, /<p>Tokens, with <code>code<\/code>\.<\/p>/);
		assert.match(dev, /<li class="family-part--standalone">/);
		assert.match(dev, /Stands alone/);
		assert.match(dev, /<a href="violet\/" aria-label="Violet: open it">Open it /);
		assert.match(dev, /href="https:\/\/github\.com\/lushly-dev\/afd\/tree\/main\/alfred"/);
		assert.deepEqual(checkSiteText('site/index.html', dev, map.parts).errors, []);
		assert.equal(checkSiteText('site/index.html', dev, map.parts).checked, 2);
		const design = renderSiteMap(map, 'site/design/index.html', DESIGN);
		assert.match(design, /<h3 class="family-group-name">/);
		assert.match(design, /<a href="violet\/" aria-label="Violet: try it">/);
	});

	it('draws only the parts a page asks for, in its order and without their groups', () => {
		const some = renderSiteMap(map, 'site/design/index.html', {
			...DESIGN,
			parts: ['alfred', 'violet'],
		});
		assert.deepEqual(
			[...some.matchAll(/class="family-name">([^<]+)</g)].map((match) => match[1]),
			['Alfred', 'Violet']
		);
		assert.doesNotMatch(some, /family-group-name/);
		const alfred = renderSiteMap(map, 'site/design/index.html', { ...DESIGN, parts: ['alfred'] });
		assert.doesNotMatch(alfred, /Violet|stands alone/);
		assert.throws(
			() => renderSiteMap(map, 'site/design/index.html', { ...DESIGN, parts: ['gone'] }),
			/site\/design\/index\.html: the inventory's map has no part called gone/
		);
	});

	it('links a page on the other side relative to the drawing page', () => {
		const other = resolveMap({
			units: [unit('a')],
			map: {
				groups: [
					{
						id: 'g',
						label: 'G',
						parts: [
							{
								id: 'p',
								name: 'P',
								path: 'p',
								units: ['a'],
								summary: 's',
								site: { design: { page: 'p/', action: 'Go' } },
							},
						],
					},
				],
			},
		});
		assert.match(renderSiteMap(other, 'site/design/index.html', DESIGN), /href="\.\.\/p\/"/);
	});

	it('refuses a missing summary, a bad side and a page that does not exist', () => {
		const root = mkdtempSync(join(tmpdir(), 'maturity-site-'));
		try {
			mkdirSync(join(root, 'site/violet'), { recursive: true });
			writeFileSync(join(root, 'site/violet/index.html'), '');
			const parts = [
				{ id: 'ok', summary: 's', site: { dev: { page: 'violet/', action: 'Go' } } },
				{ id: 'bare' },
				{ id: 'side', summary: 's', site: { web: { page: 'violet/', action: 'Go' } } },
				{ id: 'gone', summary: 's', site: { dev: { page: 'nowhere/', action: 'Go' } } },
			];
			const errors = checkSitePages(root, { parts });
			assert.equal(errors.length, 3);
			assert.match(errors[0], /bare has no summary/);
			assert.match(errors[1], /side: site side must be dev or design/);
			assert.match(errors[2], /site\/nowhere\/index\.html does not exist/);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe('surfaces', () => {
	const parts = [{ id: 'violet', name: 'Violet', group: 'design', maturity: 'preview' }];
	const build = [{ id: 'rust', name: 'Rust', group: 'build', maturity: 'preview' }];

	it('README rows state exactly their part word', () => {
		assert.deepEqual(
			checkReadmeRows('| [**Violet**](x) | A token engine | Preview, on npm |', parts),
			[]
		);
		assert.equal(checkReadmeRows('| Violet | In the repository only |', parts).length, 1);
		assert.equal(checkReadmeRows('| Violet | Preview | Beta |', parts).length, 1);
		assert.match(checkReadmeRows('no table', parts)[0], /no table row names Violet/);
	});

	it('llms.txt states every part outside the build group, with its word', () => {
		assert.deepEqual(checkLlmsLines('- [Violet](u): tokens. Status: Preview.', parts), []);
		assert.equal(checkLlmsLines('- [Violet](u): tokens. In the repository.', parts).length, 1);
		assert.match(
			checkLlmsLines('- **Violet**: tokens. Status: Beta.', parts)[0],
			/no "- \[Violet\]\(" line/
		);
		assert.deepEqual(checkLlmsLines('', build), [], 'the build group is listed by package name');
	});

	it("reads a label's words with no markup left, even from split tags", () => {
		assert.equal(visibleText('<b>Preview</b>,\n  on <code>npm</code>'), 'Preview, on npm');
		assert.equal(visibleText('<<b>script>x'), 'x');
		assert.ok(!visibleText('<scr<b>ipt>alert(1)</scr</b>ipt>').includes('<'));
	});

	it('site labels open with their word, however nested, and every status label carries one', () => {
		const site = (html) => checkSiteText('f', html, parts);
		const good = site(
			'<span data-maturity="violet" class="mono family-status">Preview, on npm</span>'
		);
		assert.deepEqual(good, { errors: [], checked: 1 });
		assert.equal(
			site('<span data-maturity="violet" class="family-status">In preview, on npm</span>').errors
				.length,
			1
		);
		const nested = site(
			'<div class="area-status"><p><strong data-maturity="violet">Beta.</strong> On npm.</p></div>'
		);
		assert.equal(nested.checked, 1);
		assert.match(nested.errors[0], /expected it to open with "Preview"/);
		assert.match(
			site('<span class="mono family-status">Preview</span>').errors[0],
			/no data-maturity/
		);
		assert.match(
			site('<span class="edition">In preview</span>').errors[0],
			/\.edition label has no data-maturity/
		);
		assert.deepEqual(site('<span data-maturity="none" class="edition">Open source, MIT</span>'), {
			errors: [],
			checked: 0,
		});
		assert.deepEqual(site('<span class="footer-edition">AFD / VIOLET</span>').errors, []);
		assert.match(site('<strong data-maturity="nope">Beta</strong>').errors[0], /unknown part/);
	});
});

describe('checkRegistries', () => {
	/** The versions a real registry body holds: the placeholder is published deprecated. */
	const versions = {
		'0.0.0-bootstrap.0': { deprecated: 'Placeholder; install @preview.' },
		'1.0.0-preview.1': {},
		'1.0.0': {},
	};

	/** Runs the registry check for one Preview npm package whose registry answers with `tags`. */
	async function previewWith(tags, answer) {
		const realFetch = globalThis.fetch;
		globalThis.fetch =
			answer ??
			(async () => new Response(JSON.stringify({ 'dist-tags': tags, versions }), { status: 200 }));
		try {
			return await checkRegistries(
				{
					units: [
						unit('p', {
							maturity: 'preview',
							distributions: [
								{ name: '@x/p', registry: 'npm', format: 'npm', manifest: 'p/package.json' },
							],
						}),
					],
				},
				{ releaseLag: {}, pendingFirstPublish: {} }
			);
		} finally {
			globalThis.fetch = realFetch;
		}
	}

	it('excuses a release published before the ladder only while it is the served version', async () => {
		const realFetch = globalThis.fetch;
		const pypi = async (version, status, releaseLag) => {
			globalThis.fetch = async () =>
				new Response(JSON.stringify({ info: { version, classifiers: [status] } }), { status: 200 });
			try {
				return await checkRegistries(
					{
						units: [
							unit('py', {
								distributions: [
									{ name: 'py', registry: 'pypi', format: 'python', manifest: 'py/pyproject.toml' },
								],
							}),
						],
					},
					{ releaseLag, pendingFirstPublish: {} }
				);
			} finally {
				globalThis.fetch = realFetch;
			}
		};
		const alpha = 'Development Status :: 3 - Alpha';
		const beta = 'Development Status :: 4 - Beta';
		const lag = { 'pypi:py': { version: '0.13.0', issue: '#1' } };
		const excused = await pypi('0.13.0', alpha, lag);
		assert.deepEqual(excused.errors, []);
		assert.match(excused.warnings[0], /0\.13\.0 was released before the ladder \(#1\)/);
		assert.match(
			(await pypi('0.13.0', alpha, {})).errors[0],
			/says "Development Status :: 3 - Alpha"/
		);
		assert.match(
			(await pypi('0.14.0', alpha, lag)).errors[0],
			/exemption for 0\.13\.0 has expired/
		);
		assert.match((await pypi('0.13.0', beta, lag)).errors[0], /now agrees with the ladder; remove/);
		assert.deepEqual((await pypi('0.14.0', beta, {})).errors, []);
		const stale = await pypi('0.14.0', beta, { 'pypi:renamed': { version: '1.0.0', issue: '#1' } });
		assert.match(
			stale.errors[0],
			/^pypi:renamed: the release-lag exemption names no published unit/
		);
	});

	it('reports an unreachable registry as unchecked, never as a mismatch', async () => {
		// The scheduled workflow fails only on a mismatch, so an outage must not read as one.
		for (const answer of [
			async () => {
				throw new TypeError('fetch failed');
			},
			async () => new Response('busy', { status: 503 }),
		]) {
			const result = await previewWith({}, answer);
			assert.deepEqual(result.errors, []);
			assert.match(result.unchecked[0], /^@x\/p: /);
		}
	});

	it("keeps a Preview package's latest on the 0.0.0 placeholder, as the release plan requires", async () => {
		const placeholder = await previewWith({
			latest: '0.0.0-bootstrap.0',
			preview: '1.0.0-preview.1',
		});
		assert.deepEqual([placeholder.errors, placeholder.warnings], [[], []]);
		const onPreview = await previewWith({ latest: '1.0.0-preview.1', preview: '1.0.0-preview.1' });
		assert.match(
			onPreview.errors[0],
			/latest is 1\.0\.0-preview\.1; it stays on the 0\.0\.0 placeholder/
		);
		const onRelease = await previewWith({ latest: '1.0.0', preview: '1.0.0-preview.1' });
		assert.match(onRelease.errors[0], /latest is 1\.0\.0;/);
		const noPreview = await previewWith({ latest: '0.0.0-bootstrap.0' });
		assert.match(noPreview.errors[0], /npm has no preview tag/);
		const noLatest = await previewWith({ preview: '1.0.0-preview.1' });
		assert.match(noLatest.errors[0], /latest is missing/);
		const notAVersion = await previewWith({
			latest: '0.0.0-not a version',
			preview: '1.0.0-preview.1',
		});
		assert.match(notAVersion.errors[0], /latest is 0\.0\.0-not a version;/);
	});

	it('reports github-release-oci as GitHub Releases and GHCR rather than a git tag', async () => {
		const result = await checkRegistries(
			{
				units: [
					unit('umbel-first-party', {
						maturity: 'preview',
						routes: ['github-release-oci'],
						distributions: [
							{
								name: 'umbel-first-party',
								registry: 'github-release-oci',
								format: 'rust',
								manifest: 'endpoints/umbel/first-party/Cargo.toml',
							},
						],
					}),
				],
			},
			{ releaseLag: {}, pendingFirstPublish: {} }
		);
		assert.deepEqual(result.errors, []);
		assert.match(result.unchecked[0], /GitHub Releases and GHCR/);
		assert.doesNotMatch(result.unchecked[0], /a git tag/);
	});

	it('excuses a crate awaiting its first publish only while crates.io returns 404, and expires once published', async () => {
		const realFetch = globalThis.fetch;
		const cratesCheck = async (statusByCrate, pendingFirstPublish) => {
			globalThis.fetch = async (url) => {
				const name = String(url).split('/').pop();
				const status = statusByCrate[name] ?? 404;
				return status === 200
					? new Response(JSON.stringify({ crate: { max_stable_version: '0.1.0' } }), {
							status: 200,
						})
					: new Response('not found', { status });
			};
			try {
				return await checkRegistries(
					{
						units: [
							unit('umbel-store', {
								maturity: 'preview',
								routes: ['crates-tag'],
								distributions: [
									{
										name: 'umbel-store',
										registry: 'crates',
										format: 'rust',
										manifest: 'endpoints/umbel/store/Cargo.toml',
									},
								],
							}),
							unit('umbel-sdk', {
								maturity: 'preview',
								routes: ['crates-tag'],
								distributions: [
									{
										name: 'umbel-sdk',
										registry: 'crates',
										format: 'rust',
										manifest: 'endpoints/umbel/sdk/Cargo.toml',
									},
								],
							}),
						],
					},
					{ releaseLag: {}, pendingFirstPublish }
				);
			} finally {
				globalThis.fetch = realFetch;
			}
		};
		const excused = await cratesCheck({ 'umbel-store': 404, 'umbel-sdk': 404 });
		assert.deepEqual(excused.errors, []);
		assert.equal(excused.warnings.length, 2);
		assert.match(excused.warnings[0], /umbel-store: not on crates\.io yet.*#4927/);
		assert.match(excused.warnings[1], /umbel-sdk: not on crates\.io yet.*#4927/);

		const unexcused = await cratesCheck({ 'umbel-store': 404, 'umbel-sdk': 404 }, {});
		assert.deepEqual(unexcused.errors, [
			'umbel-store: not on crates.io',
			'umbel-sdk: not on crates.io',
		]);

		const published = await cratesCheck({ 'umbel-store': 200, 'umbel-sdk': 404 });
		assert.equal(published.errors.length, 1);
		assert.match(
			published.errors[0],
			/umbel-store: crates\.io now serves this crate; remove its pending-first-publish exemption/
		);

		const stale = await cratesCheck(
			{ 'umbel-store': 200, 'umbel-sdk': 200 },
			{ 'crates:removed-crate': { issue: '#1' } }
		);
		assert.match(
			stale.errors[0],
			/^crates:removed-crate: the pending-first-publish exemption names no published crates\.io unit/
		);
	});

	it('rejects non-crates keys in pendingFirstPublish even when that unit is published', async () => {
		const realFetch = globalThis.fetch;
		globalThis.fetch = async () =>
			new Response(JSON.stringify({ 'dist-tags': { latest: '1.0.0' }, versions }), { status: 200 });
		try {
			const result = await checkRegistries(
				{
					units: [
						unit('p', {
							maturity: 'beta',
							distributions: [
								{ name: '@x/p', registry: 'npm', format: 'npm', manifest: 'p/package.json' },
							],
						}),
					],
				},
				{ releaseLag: {}, pendingFirstPublish: { 'npm:@x/p': { issue: '#1' } } }
			);
			assert.match(
				result.errors[0],
				/^npm:@x\/p: the pending-first-publish exemption names no published crates\.io unit/
			);
		} finally {
			globalThis.fetch = realFetch;
		}
	});
});

describe('this repository', () => {
	it('states one status per part on every surface', () => {
		assert.deepEqual(checkRepository().errors, []);
	});
});
