/**
 * @fileoverview Where an app made in the builder runs (D266, #5776; phase 7 specification, 5.5): a new one in projects,
 * its documents made in the project its person is in, and one made before as it was until its maker changes it. On
 * `p7-base`, whose Groceries draft has no `[app]`, as every draft made before D266.
 */

import { afterEach, describe, expect, it } from 'vitest';
import {
	answerOf,
	codes,
	enter,
	freshKernel,
	kept,
	LEVELS,
	leave,
	levelsOf,
	make,
	must,
	publish,
	rewrite,
} from '../../scenarios/app-levels.js';
import { GROCERIES } from '../../scenarios/p7-drafts.js';
import { p7Base, type SeededKernel } from '../../scenarios/seeds.js';
import { installAs } from '../../scenarios/team-harness.js';
import { replayKernel } from '../testing.js';
import type { LoamKernel } from '../types.js';
import { ARTIFACT_MANIFEST_KEYS } from './check.js';
import {
	ARTIFACT_STORE_TABLE,
	type ArtifactStoreRecordV1,
	runsInProjects,
	starterFiles,
} from './records.js';
import { sha256TextDigest } from './redact.js';

let seeded: SeededKernel | undefined;
let kernel: LoamKernel | undefined;
afterEach(async () => {
	await kernel?.dispose();
	kernel = undefined;
	await seeded?.dispose();
	seeded = undefined;
});

const storeRows = async (artifact: string) =>
	((await seeded?.store?.list<ArtifactStoreRecordV1>(ARTIFACT_STORE_TABLE))?.data ?? []).filter(
		(row) => row.artifact === artifact
	);

async function seed(): Promise<LoamKernel> {
	seeded = await p7Base();
	return seeded.kernel;
}

describe('D266: the manifest of an app made in the builder', () => {
	it('declares both levels when it is new, and app-create says so', async () => {
		const kernel = await seed();
		const created = must(
			await kernel.call<{
				artifact: { files: Record<string, string> };
				scopeLevels: string[];
			}>('app-create', { title: 'Pantry' })
		);
		expect(created.artifact.files['loam-app.toml']).toContain(LEVELS);
		expect(created.scopeLevels).toEqual(['workspace', 'project']);
	});

	it('may hold [app] scope_levels and no other key of [app], and always runs outside projects too', async () => {
		const kernel = await seed();
		expect(ARTIFACT_MANIFEST_KEYS.app).toEqual(['scope_levels']);
		const { artifact, revision, manifest } = await make(kernel, 'Pantry');
		let at = revision;
		const read = async (levels: string) => {
			const next = await rewrite(kernel, artifact, at, {
				'loam-app.toml': manifest.replace(LEVELS, levels),
			});
			at = next.revision;
			return codes(next.report);
		};
		const none = { refused: [], warned: [] };
		expect(await read(LEVELS)).toEqual(none);
		expect(await read('')).toEqual(none);
		expect(await read('[app]\nscope_levels = ["workspace"]\n')).toEqual(none);
		expect((await read('[app]\nscope_levels = ["project"]\n')).refused).toEqual([
			'APP_LEVELS_REFUSED app.scope_levels',
		]);
		expect((await read(`${LEVELS}resource_keys = { "pantry-kept" = "id" }\n`)).refused).toContain(
			'APP_MANIFEST_KEY_REFUSED app.resource_keys'
		);
	});
});

describe('D266: a new app, made in a project', () => {
	it('makes its documents in that project, and none outside one', async () => {
		const kernel = await seed();
		const project = await enter(kernel, 'Shop');
		const { artifact, instance, revision } = await make(kernel, 'Pantry');
		await publish(kernel, artifact, revision);
		expect(await levelsOf(kernel, instance)).toEqual(['workspace', 'project']);
		const made = must(
			await kernel.call<{ scope: { project?: string } }>('document-create', {
				type: `${instance}-list`,
			})
		);
		expect(made.scope.project).toBe(project);
		await leave(kernel);
		expect((await kernel.call('document-create', { type: `${instance}-list` })).error?.code).toBe(
			'DOCUMENT_SCOPE_UNSUPPORTED'
		);
	});

	it('keeps what it keeps in each project apart, and reaches nothing outside the one it runs in', async () => {
		const kernel = await seed();
		const { artifact, instance, revision } = await make(kernel, 'Pantry', undefined, true);
		await publish(kernel, artifact, revision);
		must(await kernel.call(`${instance}-keep`, { text: 'outside' }));
		const shop = await enter(kernel, 'Shop');
		expect(await kept(kernel, instance)).toEqual({
			note: null,
			scope: { workspace: 'personal', project: shop },
		});
		// Its handler asks for the workspace by the one name an app may give a scope.
		for (const name of ['kept', 'document-list', 'scope-get'])
			expect(
				answerOf(await kernel.call(`${instance}-call`, { name, wide: true })).error,
				name
			).toMatchObject({
				code: 'SCOPE_NOT_GRANTED',
				suggestion: expect.stringContaining('opened outside one'),
			});
		// Nor is it shown what it said it did outside.
		const events = async () =>
			(
				answerOf(await kernel.call(`${instance}-call`, { name: 'event-list' })).data as {
					events: Array<{ scope?: { project?: string } }>;
				}
			).events;
		const seen = await events();
		expect(seen.every((event) => event.scope?.project === shop)).toBe(true);
		must(await kernel.call(`${instance}-keep`, { text: 'shop' }));
		expect((await events()).length).toBeGreaterThan(seen.length);
		await enter(kernel, 'Studio');
		expect((await kept(kernel, instance)).note).toBeNull();
		await leave(kernel);
		// Outside a project it finds what it kept there, and the wide call is no wider.
		expect((await kept(kernel, instance)).note).toBe('outside');
		expect(
			answerOf(await kernel.call(`${instance}-call`, { name: 'kept', wide: true }))
		).toMatchObject({ success: true, data: { note: 'outside' } });
	});
});

describe('D266: an app made before it', () => {
	it('works in a project as it did: at the workspace, its store and documents there, through an update', async () => {
		const kernel = await seed();
		expect(runsInProjects({})).toBe(false);
		await publish(kernel, GROCERIES.id, GROCERIES.revision);
		must(await kernel.call('groceries-item-add', { name: 'Oats' }));
		await enter(kernel, 'Shop');
		const items = async () =>
			must(await kernel.call<{ items: unknown[] }>('groceries-item-list', {})).items;
		expect(await items()).toEqual([{ name: 'Oats' }]);
		// An update whose maker says nothing of levels changes none, and nobody is told of any.
		const next = await rewrite(kernel, GROCERIES.id, GROCERIES.revision, { 'README.md': 'List.' });
		expect(codes(next.report).warned).toEqual([]);
		await publish(kernel, GROCERIES.id, next.revision);
		expect(await levelsOf(kernel, 'groceries')).toEqual(['workspace']);
		must(await kernel.call('groceries-item-add', { name: 'Rice' }));
		expect(await items()).toEqual([{ name: 'Oats' }, { name: 'Rice' }]);
		expect((await storeRows(GROCERIES.id)).map((row) => row.scopeKey)).toEqual(['w']);
	});

	it('makes and reads its documents outside projects, as it did, and still previews at the workspace', async () => {
		const kernel = await seed();
		const old = await make(kernel, 'Pantry', (manifest) => manifest.replace(`${LEVELS}\n`, ''));
		await publish(kernel, old.artifact, old.revision);
		const document = must(
			await kernel.call<{ id: string; scope: { project?: string } }>('document-create', {
				type: `${old.instance}-list`,
			})
		);
		expect(document.scope.project).toBeUndefined();
		await enter(kernel, 'Shop');
		// It runs at the workspace whatever is open, so its wide call is allowed, as it was.
		expect(
			answerOf(
				await kernel.call(`${old.instance}-call`, {
					name: 'document-content-get',
					input: { document: document.id },
					wide: true,
				})
			).success
		).toBe(true);
		must(await kernel.call('app-preview', { artifact: old.artifact, revision: old.revision }));
		expect((await kept(kernel, old.instance, { copy: 'preview' })).scope).toEqual({
			workspace: 'personal',
		});
	});

	it('runs in projects once its maker says so: they are told, and what it kept is there outside one', async () => {
		const kernel = await seed();
		const old = await make(kernel, 'Pantry', (manifest) => manifest.replace(`${LEVELS}\n`, ''));
		await publish(kernel, old.artifact, old.revision);
		must(await kernel.call(`${old.instance}-keep`, { text: 'before' }));
		const document = must(
			await kernel.call<{ id: string }>('document-create', { type: `${old.instance}-list` })
		);

		const next = await rewrite(kernel, old.artifact, old.revision, {
			'loam-app.toml': old.manifest.replace('[view]\n', `${LEVELS}\n[view]\n`),
		});
		const warning = next.report.warnings.find((each) => each.code === 'APP_LEVELS_CHANGED');
		expect(warning?.message).toBe(
			'This version runs in projects too. To see what it kept outside them, open it outside one.'
		);
		// An agent's publish says it to the person who answers.
		const asked = await kernel.agent.call('app-publish', {
			artifact: old.artifact,
			revision: next.revision,
			changelog: 'In projects.',
		});
		expect(asked.error?.code).toBe('CONFIRMATION_PENDING');
		const listed = must(
			await kernel.call<{ notifications: Array<{ confirmation?: { prompt?: string } }> }>(
				'notification-list',
				{ kind: 'confirmation', limit: 1 }
			)
		);
		expect(listed.notifications[0]?.confirmation?.prompt).toContain(warning?.message);

		await publish(kernel, old.artifact, next.revision);
		const shop = await enter(kernel, 'Shop');
		expect(await kept(kernel, old.instance)).toEqual({
			note: null,
			scope: { workspace: 'personal', project: shop },
		});
		// From the project it cannot reach the document it made before; outside one it can.
		const read = () =>
			kernel.call(`${old.instance}-call`, {
				name: 'document-content-get',
				input: { document: document.id },
			});
		expect(answerOf(await read()).success).toBe(false);
		await leave(kernel);
		expect((await kept(kernel, old.instance)).note).toBe('before');
		expect(answerOf(await read()).success).toBe(true);
		must(await kernel.call('document-open', { document: document.id }));
		// The next check, of an app that runs there already, says nothing.
		const after = await rewrite(kernel, old.artifact, next.revision, { 'README.md': 'x' });
		expect(codes(after.report).warned).toEqual([]);
	});
});

describe('D266: on a journal of its own, installs and replays', () => {
	async function fresh() {
		const made = await freshKernel();
		kernel = made.kernel;
		return made;
	}

	it('asks before a version at other levels is installed, in words that fit the question however long the name', async () => {
		const made = await fresh();
		const old = await make(made.kernel, 'Pantry'.repeat(6), (manifest) =>
			manifest.replace(`${LEVELS}\n`, '')
		);
		expect(old.instance).toHaveLength(32);
		await publish(made.kernel, old.artifact, old.revision);
		const next = await rewrite(made.kernel, old.artifact, old.revision, {
			'loam-app.toml': old.manifest.replace('[view]\n', `${LEVELS}\n[view]\n`),
		});
		await publish(made.kernel, old.artifact, next.revision);
		for (const [version, levels] of [
			[1, ['workspace']],
			[2, ['workspace', 'project']],
		] as const) {
			must(await installAs(made.kernel, { artifact: old.artifact, version }));
			expect(await levelsOf(made.kernel, old.instance)).toEqual(levels);
		}
		const asked = (await made.journal.read())
			.filter((each) => each.command === 'prompt-settle')
			.map((each) => (each.input as { open?: { prompt: string } }).open?.prompt);
		expect(asked).toEqual([
			expect.stringContaining('This version does not run in projects.'),
			expect.stringContaining('This version runs in projects too.'),
		]);
		// A team version's question is 8 characters longer, and a question holds 200.
		for (const prompt of asked) expect(prompt?.length).toBeLessThanOrEqual(192);
	});

	it('runs a published app in the project and at the workspace as the journal has it, an older version too', async () => {
		const made = await fresh();
		const old = await make(made.kernel, 'Pantry', (manifest) =>
			manifest.replace(`${LEVELS}\n`, '')
		);
		await publish(made.kernel, old.artifact, old.revision);
		must(await made.kernel.call(`${old.instance}-keep`, { text: 'before' }));
		await enter(made.kernel, 'Shop');
		expect((await kept(made.kernel, old.instance)).note).toBe('before');
		const next = await rewrite(made.kernel, old.artifact, old.revision, {
			'loam-app.toml': old.manifest.replace('[view]\n', `${LEVELS}\n[view]\n`),
		});
		await publish(made.kernel, old.artifact, next.revision);
		expect((await kept(made.kernel, old.instance)).note).toBeNull();
		await made.kernel.call(`${old.instance}-call`, { name: 'kept', wide: true });
		must(await made.kernel.call('document-create', { type: `${old.instance}-list` }));
		await leave(made.kernel);
		expect((await kept(made.kernel, old.instance)).note).toBe('before');
		const replay = await replayKernel(await made.journal.read(), made.options);
		expect(replay.report.diverged).toBe(false);
	});

	it('makes the draft an app-create journaled before D266 made, which ran in no project', async () => {
		const made = await fresh();
		const created = must(
			await made.kernel.call<{ artifact: { id: string; instance: string } }>('app-create', {
				title: 'Pantry',
				headless: true,
			})
		).artifact;
		const entries = structuredClone(await made.journal.read());
		// The entry as it was: no levels answered, and the starter without `[app]`.
		const data = entries.find((each) => each.command === 'app-create')?.result.data as {
			artifact: { files: Record<string, unknown> };
			scopeLevels?: unknown;
		};
		expect(data.scopeLevels).toEqual(['workspace', 'project']);
		delete data.scopeLevels;
		const before = starterFiles({
			instance: created.instance,
			title: 'Pantry',
			headless: true,
			workspaceOnly: true,
		})['loam-app.toml'] as string;
		expect(before).not.toContain('[app]');
		data.artifact.files['loam-app.toml'] =
			typeof data.artifact.files['loam-app.toml'] === 'string' ? before : sha256TextDigest(before);
		const replay = await replayKernel(entries, { ...made.options, keep: true });
		expect(replay.report.diverged).toBe(false);
		await kernel?.dispose();
		kernel = replay.kernel;
		const { files } = must(
			await (kernel as LoamKernel).call<{ files: Record<string, string> }>('app-draft-read', {
				artifact: created.id,
			})
		);
		expect(files['loam-app.toml']).toBe(before);
	});
});
