/**
 * Loam's patterns and saved copies (Patterns D2, #2827) in Chromium, through Specimen's bench over the
 * chrome's own fixtures: every gate of the checklist rules holds, the committed pack is what the fixtures
 * build, and Slice 2's exit criteria 5 and 6 hold on Loam's copies.
 */
import { cp, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { basename, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createSpecimenBench, type SpecimenBench } from '@lushly-dev/specimen';
import type { CopySourceRecord, SpecimenEntry } from '@lushly-dev/specimen/types';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const CHROME = fileURLToPath(new URL('../../../chrome/', import.meta.url));
const SPECIMENS = join(CHROME, 'specimens');

/**
 * A copy of `specimens/` of this run's own, in a folder git ignores. Its `../dist`, `../package.json` and
 * `../pack` are beside it, as the fixtures and the configuration name them.
 */
async function copyOfSpecimens(): Promise<{ run: string; root: string }> {
	await mkdir(join(CHROME, '.specimen'), { recursive: true });
	const run = await mkdtemp(join(CHROME, '.specimen', 'patterns-'));
	const root = join(run, 'specimens');
	await cp(SPECIMENS, root, {
		recursive: true,
		filter: (source) => basename(source) !== '.specimen',
	});
	await cp(join(CHROME, 'package.json'), join(run, 'package.json'));
	await symlink(join(CHROME, 'dist'), join(run, 'dist'), 'junction');
	return { run, root };
}

interface Declaration {
	tagName: string;
	attributes?: { name: string }[];
	slots?: { name: string }[];
}
interface Manifest {
	modules: { declarations: Declaration[] }[];
}

const json = async <T>(...path: string[]) => JSON.parse(await readFile(join(...path), 'utf8')) as T;

/** Every file under a pack, by its path with `/` on every platform (#3927), so two packs compare as a whole. */
async function packFiles(directory: string): Promise<Record<string, string>> {
	const entries = await readdir(directory, { recursive: true, withFileTypes: true });
	const files = entries
		.filter((entry) => entry.isFile())
		.map((entry) => join(entry.parentPath, entry.name))
		.sort();
	return Object.fromEntries(
		await Promise.all(
			files.map(async (file) => [
				relative(directory, file).split(sep).join('/'),
				await readFile(file, 'utf8'),
			])
		)
	);
}

/** Every copy's source record, by `<pattern>/<name>`. */
async function copies(root: string): Promise<Record<string, CopySourceRecord>> {
	const files = await readdir(join(root, 'patterns'), { recursive: true });
	const records = await Promise.all(
		files
			.filter((file) => /copies[\\/][^\\/]+\.json$/.test(file))
			.sort()
			.map((file) => json<CopySourceRecord>(root, 'patterns', file))
	);
	return Object.fromEntries(records.map((record) => [`${record.pattern}/${record.name}`, record]));
}

/** Reads each element's attributes and slots from the registered element itself. */
const API_MODULE = `
import { registerForCopies } from './support.js';
await registerForCopies();
export const Api = {
	render: () => {
		const out = document.createElement('pre');
		const tags = TAGS;
		out.textContent = JSON.stringify(tags.map((tag) => {
			const element = document.createElement(tag);
			document.body.append(element);
			const slots = [...element.shadowRoot.querySelectorAll('slot')].map((slot) => slot.name);
			element.remove();
			return [tag, [...customElements.get(tag).observedAttributes].sort(), slots.sort()];
		}));
		return out;
	},
};
`;

/** Each fixture a gate must refuse: the one it starts from, the fault, and the gates that fail. */
const FAULTS = {
	'close-untabbable': {
		from: 'sidebar-empty',
		fault: "shadow('loam-sidebar').querySelector('.close').tabIndex = -1",
		fails: ['close'],
	},
	'close-misnamed': {
		from: 'sidebar-empty',
		fault: "shadow('loam-sidebar').querySelector('.close').ariaLabel = 'Close something else'",
		fails: ['close'],
	},
	'heading-misnamed': {
		from: 'sidebar-empty',
		fault: "shadow('loam-sidebar').querySelector('h2').textContent = 'Something else'",
		fails: ['heading'],
	},
	'action-untabbable': {
		from: 'statusbar-action',
		fault: "shadow('loam-status-action').querySelector('button').tabIndex = -1",
		fails: ['action-focus'],
	},
	'action-small': {
		from: 'statusbar-action',
		fault:
			"Object.assign(element.querySelector('loam-status-action').style, { display: 'block', blockSize: '20px', overflow: 'hidden' })",
		fails: ['action-size'],
	},
	'bar-overflowing': {
		from: 'statusbar-action',
		fault: "element.querySelector('loam-status-item').textContent = 'wide '.repeat(400)",
		fails: ['fits'],
	},
};

const faultsModule = (entries: SpecimenEntry[]) => `
import * as fixtures from './chrome.specimens.ts';
const broken = (name, apply) => ({
	render: (...args) => {
		const { element, ready } = fixtures[name].render(...args);
		const shadow = (tag) => element.querySelector(tag).shadowRoot;
		return { element, ready: ready.then(() => apply(element, shadow)) };
	},
});
${Object.entries(FAULTS)
	.map(([id, { from, fault }]) => {
		const name = entries.find((entry) => entry.id === from)?.exportName;
		return `export const ${exportName(id)} = broken('${name}', (element, shadow) => { ${fault}; });`;
	})
	.join('\n')}
`;
const exportName = (id: string) => id.replaceAll('-', '_');

describe("Loam's patterns and saved copies", () => {
	let RUN: string;
	let ROOT: string;
	let bench: SpecimenBench;
	let manifest: Manifest;

	beforeAll(async () => {
		({ run: RUN, root: ROOT } = await copyOfSpecimens());
		manifest = await json<Manifest>(ROOT, 'custom-elements.json');
		const tags = manifest.modules.flatMap((module) =>
			module.declarations.map((item) => item.tagName)
		);
		await writeFile(
			join(ROOT, 'api.specimens.js'),
			API_MODULE.replace('TAGS', JSON.stringify(tags))
		);
		const config = await json<{ specimens: SpecimenEntry[] }>(SPECIMENS, 'specimen.config.json');
		// Only what a pattern binds: the pack holds no component, so no other fixture reaches it.
		const bound = config.specimens.filter((entry) => 'patternSetup' in entry);
		await writeFile(
			join(ROOT, 'specimen.config.json'),
			JSON.stringify({
				...config,
				specimens: [
					...bound,
					{ id: 'api', title: 'Api', module: './api.specimens.js', exportName: 'Api' },
				],
			})
		);
		bench = await createSpecimenBench({ root: ROOT });
	});
	afterAll(async () => {
		await bench?.close();
		if (RUN) await rm(RUN, { recursive: true, force: true });
	});

	it('gates every keep statement, on the fixtures and on the saved copies', async () => {
		for (const name of await readdir(join(SPECIMENS, 'patterns'))) {
			const pattern = await json<{ keep: { id: string; gate?: string }[] }>(
				SPECIMENS,
				'patterns',
				name,
				'pattern.json'
			);
			expect(pattern.keep.length, name).toBeGreaterThan(0);
			for (const keep of pattern.keep) expect(keep.gate, keep.id).toBeDefined();
		}
		const gates = bench.list({ kind: 'gate', limit: 100 });
		for (const [copy, record] of Object.entries(await copies(SPECIMENS)))
			expect(
				gates.some((gate) => gate.id.startsWith(`${copy.replace('/', '--')}--gate--`)),
				`${copy} (${record.status}) has gates`
			).toBe(true);
		const run = await bench.runSuite({ filter: { kind: ['gate'] } });
		expect(run.stories.filter((story) => story.status !== 'passed')).toEqual([]);
		expect(run.counts.passed).toBe(gates.length);
	}, 120_000);

	it('fails the gate a fault breaks, and no other', async () => {
		const { run, root } = await copyOfSpecimens();
		let faulty: SpecimenBench | undefined;
		try {
			const config = await json<{ specimens: SpecimenEntry[] }>(root, 'specimen.config.json');
			await writeFile(join(root, 'faults.specimens.js'), faultsModule(config.specimens));
			await writeFile(
				join(root, 'specimen.config.json'),
				JSON.stringify({
					...config,
					specimens: Object.entries(FAULTS).map(([id, { from }]) => ({
						...config.specimens.find((entry) => entry.id === from),
						id,
						title: id,
						module: './faults.specimens.js',
						exportName: exportName(id),
					})),
				})
			);
			// A copy's gates run from the fixture it was saved from, and these stand in for none.
			await Promise.all(
				(await readdir(join(root, 'patterns'))).map((pattern) =>
					rm(join(root, 'patterns', pattern, 'copies'), { recursive: true, force: true })
				)
			);
			faulty = await createSpecimenBench({ root });
			const result = await faulty.runSuite({ filter: { kind: ['gate'] } });
			const failed = result.stories
				.filter((story) => story.status !== 'passed')
				.map((story) => story.id);
			expect(failed.sort()).toEqual(
				Object.entries(FAULTS)
					.flatMap(([id, { fails }]) => fails.map((gate) => `${id}--gate--${gate}`))
					.sort()
			);
			expect(result.counts.passed).toBeGreaterThan(failed.length);
		} finally {
			await faulty?.close();
			await rm(run, { recursive: true, force: true });
		}
	}, 120_000);

	it('declares the attributes and slots the elements have', async () => {
		const observation = await bench.render({ id: 'api' });
		const text = observation.channels.a11y.snapshot + observation.channels.dom.normalized;
		const declared = manifest.modules.flatMap((module) =>
			module.declarations.map((item) => [
				item.tagName,
				(item.attributes ?? []).map((attribute) => attribute.name).sort(),
				(item.slots ?? []).map((slot) => slot.name).sort(),
			])
		);
		expect(declared.length).toBeGreaterThan(0);
		const unescaped = text.replaceAll('&quot;', '"');
		for (const item of declared) expect(unescaped).toContain(JSON.stringify(item));
	});

	it('criterion 6: each copy is complete, and builds the committed pack again', async () => {
		const records = await copies(SPECIMENS);
		expect(Object.keys(records)).toEqual([
			'app-notice/embedded',
			'side-part/inspector-empty',
			'side-part/sidebar-empty',
			'status-bar/with-action',
		]);
		for (const [copy, record] of Object.entries(records)) {
			expect(record.status, copy).toBe('complete');
			expect(record.themeStylesheet, copy).toBe('@lushly-dev/loam-theme/loam-theme.css');
			// Captured again from its fixture and mounted alone, it is the same and loses nothing.
			const { id, target } = record.origin;
			const saved = await bench.patternSave({
				id,
				...(target ? { target } : {}),
				pattern: record.pattern,
				name: record.name,
				replace: true,
			});
			expect(saved, copy).toMatchObject({
				status: 'complete',
				revision: record.revision,
				stripped: [],
				remount: { same: true, errors: [] },
			});
		}
		const packed = await bench.pack();
		expect(packed.problems).toEqual([]);
		expect(await packFiles(join(RUN, 'pack'))).toEqual(await packFiles(join(CHROME, 'pack')));
	}, 180_000);

	it('criterion 5: an API change names every copy that uses the element, and no other', async () => {
		const file = join(ROOT, 'custom-elements.json');
		const before = await copies(ROOT);
		expect((await bench.pack()).problems).toEqual([]);
		const packed = Object.keys(await packFiles(join(RUN, 'pack')));
		for (const copy of Object.keys(before))
			expect(packed).toContain(`data/loam/patterns/${copy}.json`);
		const stale = async () => {
			const check = await bench.packCheck({ fingerprintsOnly: true });
			if (!('stale' in check)) throw new Error('not a fingerprint check');
			return check.stale.map((entry) => `${entry.pattern}/${entry.name}`);
		};
		expect(await stale()).toEqual([]);
		const changed = structuredClone(manifest);
		for (const item of changed.modules.flatMap((module) => module.declarations))
			if (item.tagName === 'loam-empty-state') item.attributes?.push({ name: 'tone' });
		await writeFile(file, JSON.stringify(changed));
		const uses = ['side-part/inspector-empty', 'side-part/sidebar-empty'];
		expect(await stale()).toEqual(uses);

		// Saved and packed again, they are current, and the revision their copies carry is the same.
		const refreshed = await bench.patternSave({ refreshStale: true });
		if (!('refreshed' in refreshed)) throw new Error('not a batch refresh');
		expect(refreshed.failed).toEqual([]);
		expect(refreshed.downgraded).toEqual([]);
		expect(refreshed.refreshed.map((copy) => `${copy.pattern}/${copy.implementation}`)).toEqual(
			uses
		);
		await bench.pack();
		expect(await stale()).toEqual([]);
		const after = await copies(ROOT);
		for (const copy of Object.keys(before)) {
			expect(after[copy]?.revision, copy).toBe(before[copy]?.revision);
			if (uses.includes(copy))
				expect(after[copy]?.fingerprint, copy).not.toBe(before[copy]?.fingerprint);
			else expect(after[copy], copy).toEqual(before[copy]);
		}
	}, 180_000);
});
