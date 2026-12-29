import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type LoadedConfig, loadConfig } from './config.js';
import { computeCoverage } from './coverage.js';
import { checkPack } from './pack.js';
import { buildPack } from './pack-build.js';
import { exportPack } from './pack-files.js';
import { checkFingerprints } from './pack-fingerprints.js';
import { copyFingerprint, copyManifests, copyRevision } from './pattern-copies.js';
import { computePatternCoverage } from './pattern-coverage.js';
import { packFingerprintCheckRunSchema } from './schema.js';
import type { CopySourceRecord, PackConfig } from './types.js';

/**
 * Patterns B5 Slice 2 (#2823) with no browser: complete saved copies in Pack Format 2, export's
 * recheck of them, and `specimen-pack-check { fingerprintsOnly: true }` (job 7's first and last
 * steps). The gated, rendered steps run in `pattern-save.test.ts`.
 */

const KEEP_ID = 'empty-collection.keep.says-what-fills-it';

const manifest = (fieldAttribute: string) =>
	JSON.stringify({
		schemaVersion: '1.0.0',
		modules: [
			{
				path: 'a.js',
				declarations: [
					{
						kind: 'class',
						name: 'ExampleField',
						tagName: 'example-field',
						customElement: true,
						attributes: [{ name: fieldAttribute, type: { text: 'string' } }],
					},
					{
						kind: 'class',
						name: 'ExampleSelect',
						tagName: 'example-select',
						customElement: true,
						attributes: [{ name: 'value', type: { text: 'string' } }],
						slots: [{ name: '' }],
					},
				],
			},
		],
	});

const HTML = {
	'collection-empty':
		'<section aria-label="Orders"><h2>No orders yet</h2><example-field label="Search"></example-field><example-select></example-select></section>\n',
	'fruit-picker': '<example-select value="apple"></example-select>\n',
	'draft-one': '<section aria-label="Draft"></section>\n',
	edited: '<section aria-label="Edited"></section>\n',
} as const;
const CSS = 'section { padding: 12px; color: var(--ink); }\n';

describe('Patterns B5 Slice 2: copy records in Pack Format 2', () => {
	let root: string;
	let config: LoadedConfig;
	let pack: PackConfig;
	const copies = () => join(root, 'specimens', 'patterns', 'empty-collection', 'copies');
	const reload = async () => {
		config = await loadConfig({ root });
		pack = config.config.pack as PackConfig;
	};
	const build = async () => {
		const schemas = Object.values(config.schemas);
		const patternCoverage = await computePatternCoverage({
			config,
			workers: 1,
			runGate: () => {
				throw new Error('No gate runs: every keep statement here is ungated.');
			},
		});
		return buildPack({
			config: pack,
			schemas,
			...(config.guides ? { guides: config.guides } : {}),
			...(config.patterns ? { patterns: config.patterns } : {}),
			coverage: computeCoverage(schemas, []),
			patternCoverage,
			cases: [],
			examples: [],
		});
	};
	const commit = async (files: Map<string, string>) => {
		await rm(join(root, 'pack'), { recursive: true, force: true });
		for (const [path, text] of files) {
			await mkdir(dirname(join(root, 'pack', path)), { recursive: true });
			await writeFile(join(root, 'pack', path), text);
		}
	};
	const writeCopy = async (
		name: keyof typeof HTML,
		fields: Partial<CopySourceRecord>,
		fingerprintOf: (tags: string[]) => string
	) => {
		const dependencies = fields.dependencies ?? [];
		const record: CopySourceRecord = {
			pattern: 'empty-collection',
			name,
			status: 'complete',
			editedInPlace: false,
			origin: { id: 'orders-empty', target: { role: 'region', name: 'Orders' } },
			dependencies,
			tokens: ['--ink'],
			stripped: [],
			revision: copyRevision(HTML[name], CSS),
			fingerprint: fingerprintOf(dependencies),
			...fields,
		};
		await writeFile(join(copies(), `${name}.json`), JSON.stringify(record));
		await writeFile(join(copies(), `${name}.html`), HTML[name]);
		await writeFile(join(copies(), `${name}.css`), CSS);
	};

	beforeAll(async () => {
		root = await realpath(await mkdtemp(join(tmpdir(), 'specimen-b5-copies-')));
		await writeFile(join(root, 'manifest.json'), manifest('label'));
		await writeFile(join(root, 'a.js'), 'export const A = {};');
		await writeFile(
			join(root, 'package.json'),
			JSON.stringify({ name: 'example-components', version: '1.0.0' })
		);
		await writeFile(
			join(root, 'specimen.config.json'),
			JSON.stringify({
				manifest: './manifest.json',
				specimens: [{ id: 'orders-empty', title: 'Orders', module: './a.js', exportName: 'A' }],
				pack: {
					library: 'example',
					title: 'Example',
					prefix: 'example-',
					directory: './pack',
					package: './package.json',
				},
			})
		);
		await mkdir(copies(), { recursive: true });
		await writeFile(
			join(root, 'specimens', 'patterns', 'empty-collection', 'pattern.json'),
			JSON.stringify({
				pattern: 'empty-collection',
				scope: 'composition',
				summary: 'Tell people a collection is empty and what fills it.',
				keep: [{ id: KEEP_ID, text: 'The region says what fills it.' }],
			})
		);
		await reload();
		const manifests = await copyManifests(config);
		const fingerprintOf = (tags: string[]) => copyFingerprint(tags, manifests);
		await writeCopy(
			'collection-empty',
			{ dependencies: ['example-field', 'example-select'], changeNote: 'First capture.' },
			fingerprintOf
		);
		await writeCopy(
			'fruit-picker',
			{
				dependencies: ['example-select'],
				lifecycle: 'deprecated',
				replacedBy: 'collection-empty',
				contexts: { themes: ['dark', 'light'], reason: 'Captured in two themes only.' },
			},
			fingerprintOf
		);
		await writeCopy('draft-one', { status: 'draft' }, fingerprintOf);
		await writeCopy('edited', {}, fingerprintOf);
		// Edited after it was verified: its files no longer hash to its revision.
		await writeFile(join(copies(), 'edited.html'), '<section aria-label="Changed"></section>\n');
		await reload();
	});

	afterAll(async () => {
		await rm(root, { recursive: true, force: true, maxRetries: 10 });
	});

	it('packs complete, current copies with their keep bases and lists them on their pattern', async () => {
		const built = await build();
		const prefix = 'data/example/patterns/empty-collection';
		expect([...built.files.keys()].filter((path) => path.startsWith(prefix)).sort()).toEqual([
			`${prefix}.json`,
			`${prefix}/collection-empty.json`,
			`${prefix}/fruit-picker.json`,
		]);
		const record = JSON.parse(built.files.get(`${prefix}/collection-empty.json`) as string);
		const source = config.patterns?.copies?.find(
			(copy) => copy.record.name === 'collection-empty'
		)?.record;
		expect(record).toEqual({
			format: 2,
			pattern: 'empty-collection',
			name: 'collection-empty',
			status: 'stable',
			html: HTML['collection-empty'],
			css: CSS,
			dependencies: ['example-field', 'example-select'],
			tokens: ['--ink'],
			revision: source?.revision,
			// The source record's fingerprint, unchanged (B4 decision 1).
			fingerprint: source?.fingerprint,
			changeNote: 'First capture.',
			// The origin target stays in the source record; the pack holds the id and checkpoint.
			origin: { id: 'orders-empty' },
			keep: [{ id: KEEP_ID, basis: 'ungated' }],
		});
		const picker = JSON.parse(built.files.get(`${prefix}/fruit-picker.json`) as string);
		expect(picker).toMatchObject({
			status: 'deprecated',
			replacedBy: 'collection-empty',
			contexts: { themes: ['dark', 'light'], reason: 'Captured in two themes only.' },
		});
		const pattern = JSON.parse(built.files.get(`${prefix}.json`) as string);
		expect(pattern.implementations).toEqual([
			{ kind: 'copy', name: 'collection-empty', linkage: 'copy' },
			{ kind: 'copy', name: 'fruit-picker', linkage: 'copy' },
		]);
		const encoder = new TextEncoder();
		const files = new Map([...built.files].map(([path, text]) => [path, encoder.encode(text)]));
		expect(checkPack(files, { form: 'committed' }).problems).toEqual([]);
		await commit(built.files);
	});

	it('exports the copy records with catalog entries and refuses a copy edited since', async () => {
		const run = await exportPack(config, { directory: './out' });
		expect(run.files).toContain('data/example/patterns/empty-collection/collection-empty.json');
		const catalog = JSON.parse(
			await readFile(join(root, 'out', 'data', 'example', 'library.json'), 'utf8')
		);
		expect(
			catalog.copies.map((entry: { name: string; status: string }) => [entry.name, entry.status])
		).toEqual([
			['collection-empty', 'stable'],
			['fruit-picker', 'deprecated'],
		]);

		await writeFile(join(copies(), 'fruit-picker.html'), '<example-select></example-select>\n');
		await reload();
		await expect(exportPack(config, { directory: './out' })).rejects.toThrow(
			/fruit-picker\.json: No complete saved copy describes it anymore, or its copy was edited/
		);
		await writeFile(join(copies(), 'fruit-picker.html'), HTML['fruit-picker']);
		await writeFile(
			join(copies(), 'fruit-picker.json'),
			JSON.stringify({
				...JSON.parse(await readFile(join(copies(), 'fruit-picker.json'), 'utf8')),
				changeNote: 'Changed since it was packed.',
			})
		);
		await reload();
		await expect(exportPack(config, { directory: './out' })).rejects.toThrow(
			/fruit-picker\.json: Its copy record differs from the saved copy/
		);
		const { changeNote: _, ...unchanged } = JSON.parse(
			await readFile(join(copies(), 'fruit-picker.json'), 'utf8')
		);
		await writeFile(join(copies(), 'fruit-picker.json'), JSON.stringify(unchanged));
		await reload();
		await expect(exportPack(config, { directory: './out' })).resolves.toBeDefined();
	});

	it('job 7: names only the stale copy and the tag whose declaration changed, with no browser', async () => {
		const clean = packFingerprintCheckRunSchema.parse(await checkFingerprints(config));
		expect(clean).toMatchObject({ valid: true, stale: [], changedTags: [] });

		// example-field's label attribute is renamed in the manifest; the pack is not rebuilt.
		await writeFile(join(root, 'manifest.json'), manifest('caption'));
		await reload();
		const run = packFingerprintCheckRunSchema.parse(await checkFingerprints(config));
		expect(run.valid).toBe(false);
		expect(run.stale).toEqual([
			{
				file: 'data/example/patterns/empty-collection/collection-empty.json',
				pattern: 'empty-collection',
				name: 'collection-empty',
				reason: 'fingerprint',
				// example-select is unchanged: its committed record agrees with the manifest.
				tags: ['example-field'],
				// From the source record, with the target a refresh captures again from.
				origin: { id: 'orders-empty', target: { role: 'region', name: 'Orders' } },
			},
		]);
		expect(run.changedTags).toEqual(['example-field']);

		// With no committed record to compare, a single digest cannot say which tag changed.
		await rm(join(root, 'pack', 'data', 'example', 'components', 'example-field.json'));
		const coarse = await checkFingerprints(config);
		expect(coarse.stale[0]?.tags).toEqual(['example-field', 'example-select']);

		// Component records rebuilt since the copy was saved agree with the manifest: no proof either.
		await commit((await build()).files);
		expect((await checkFingerprints(config)).stale[0]?.tags).toEqual([
			'example-field',
			'example-select',
		]);

		// Re-saving records the new fingerprint, and the rebuilt pack is clean again.
		const manifests = await copyManifests(config);
		await writeCopy(
			'collection-empty',
			{ dependencies: ['example-field', 'example-select'], changeNote: 'First capture.' },
			(tags) => copyFingerprint(tags, manifests)
		);
		await reload();
		expect((await checkFingerprints(config)).valid).toBe(false);
		await commit((await build()).files);
		expect(await checkFingerprints(config)).toMatchObject({ valid: true, stale: [] });
	});

	it('names a changed tag only when the committed records prove it', async () => {
		// The pack is clean again (job 7's last step); now example-field's attribute is renamed again.
		await writeFile(join(root, 'manifest.json'), manifest('title'));
		await reload();
		expect((await checkFingerprints(config)).stale[0]?.tags).toEqual(['example-field']);

		// A record holds what cases observed too: an observed form association is not a change.
		const selectRecord = join(root, 'pack', 'data', 'example', 'components', 'example-select.json');
		const select = JSON.parse(await readFile(selectRecord, 'utf8'));
		await writeFile(
			selectRecord,
			JSON.stringify({
				...select,
				api: { ...select.api, form: { associated: true, basis: 'observed' } },
			})
		);
		expect((await checkFingerprints(config)).stale[0]?.tags).toEqual(['example-field']);
		// A record a plugin enriched differs where nothing changed; with no proof, every tag is named.
		await writeFile(
			selectRecord,
			JSON.stringify({
				...select,
				api: {
					...select.api,
					attributes: select.api.attributes.map((item: { name: string }) => ({
						...item,
						type: "'a' | 'b'",
					})),
				},
			})
		);
		expect((await checkFingerprints(config)).stale[0]?.tags).toEqual([
			'example-field',
			'example-select',
		]);
		await writeFile(selectRecord, JSON.stringify(select));
	});

	it('reads no pack directory as no stale copies', async () => {
		await rm(join(root, 'pack'), { recursive: true, force: true });
		expect(existsSync(join(root, 'pack'))).toBe(false);
		expect(await checkFingerprints(config)).toMatchObject({ valid: true, stale: [] });
	});
});
