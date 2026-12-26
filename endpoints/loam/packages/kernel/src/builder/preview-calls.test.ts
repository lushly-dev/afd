/**
 * @fileoverview Where a preview runs and what may be asked of a person about it (D266, #5776; phase 7 specification,
 * 5.5): outside every project, whichever is open, and never through a confirmation or a suggestion, which would run by a
 * name the installed copy has too.
 */

import type { CommandResult } from '@lushly-dev/afd-core';
import { afterEach, describe, expect, it } from 'vitest';
import {
	answerOf,
	enter,
	kept,
	LEVELS,
	make,
	must,
	publish,
	rewrite,
} from '../../scenarios/app-levels.js';
import { p7Base, type SeededKernel } from '../../scenarios/seeds.js';
import type { WorkerLogEntryV1 } from '../apps/worker.js';
import { SUGGESTION_TABLE } from '../copilot/enforce.js';
import { NOTIFICATION_TABLE } from '../scope/phase4-records.js';
import type { LoamKernel, WorkerViewBroker } from '../types.js';
import { ARTIFACT_STORE_TABLE, type ArtifactStoreRecordV1 } from './records.js';

const disposed: Array<{ dispose(): Promise<void> }> = [];
afterEach(async () => {
	for (const each of disposed.splice(0)) await each.dispose();
});

async function seed(): Promise<SeededKernel> {
	const seeded = await p7Base();
	disposed.push(seeded);
	return seeded;
}

const preview = { copy: 'preview' as const };
const WORKSPACE = { workspace: 'personal' };
const NOTE = 'It runs outside projects, and you can try it in one once it is published';
const code = (result: CommandResult<unknown>) => (result.success ? 'ok' : result.error?.code);
const open = async (kernel: LoamKernel, artifact: string, revision: number) =>
	must(await kernel.call<{ note: string }>('app-preview', { artifact, revision })).note;
const rowsOf = async (seeded: SeededKernel, artifact: string) =>
	((await seeded.store?.list<ArtifactStoreRecordV1>(ARTIFACT_STORE_TABLE))?.data ?? []).filter(
		(row) => row.artifact === artifact
	);
const lines = async (kernel: LoamKernel, artifact: string) =>
	must(
		await kernel.call<{ entries: WorkerLogEntryV1[] }>('app-draft-log-list', { artifact })
	).entries.map((each) => each.text);

describe('D266: a preview runs outside every project', () => {
	it('when it opens in one, and says that it can be tried in one once it is published', async () => {
		const seeded = await seed();
		const { kernel } = seeded;
		const shop = await enter(kernel, 'Shop');
		const { artifact, instance, revision } = await make(kernel, 'Pantry', undefined, false, false);
		expect(await open(kernel, artifact, revision)).toBe(`Running revision ${revision}. ${NOTE}`);
		must(await kernel.call(`${instance}-keep`, { text: 'tried' }, preview));
		expect(await kept(kernel, instance, preview)).toEqual({ note: 'tried', scope: WORKSPACE });
		const asked = await kernel.call(`${instance}-call`, { name: 'scope-get' }, preview);
		expect(answerOf(asked).data).toMatchObject({ scope: WORKSPACE });
		// Its view too, whatever scope the page is in.
		const view = kernel.previewView(artifact, { ...WORKSPACE, project: shop }) as WorkerViewBroker;
		expect((await view.call('kept', {})).data).toEqual({ note: 'tried', scope: WORKSPACE });
		expect((await rowsOf(seeded, artifact)).map((row) => [row.copy, row.scopeKey])).toEqual([
			['preview', 'w'],
		]);
	});

	it('goes on with its console as the person goes to a project, one that is archived too', async () => {
		const { kernel } = await seed();
		const { artifact, instance, revision } = await make(kernel, 'Pantry');
		// Installed too: what holds for the installed copy in a project does not hold for the preview.
		await publish(kernel, artifact, revision);
		await open(kernel, artifact, revision);
		must(await kernel.call(`${instance}-keep`, { text: 'here' }, preview));
		const shop = await enter(kernel, 'Shop');
		expect((await kept(kernel, instance, preview)).note).toBe('here');
		must(await kernel.call('project-archive', { project: shop }));
		must(await kernel.call('scope-set', { project: shop }));
		must(await kernel.call(`${instance}-keep`, { text: 'again' }, preview));
		expect(await kept(kernel, instance, preview)).toEqual({ note: 'again', scope: WORKSPACE });
		expect(await lines(kernel, artifact)).toEqual(['here', 'again']);
	});

	it('whatever the version installed says, and says nothing of projects when its draft runs in none', async () => {
		const { kernel } = await seed();
		const old = await make(kernel, 'Pantry', (manifest) => manifest.replace(`${LEVELS}\n`, ''));
		expect(await open(kernel, old.artifact, old.revision)).toBe(`Running revision ${old.revision}`);
		await publish(kernel, old.artifact, old.revision);
		const shop = await enter(kernel, 'Shop');
		const on = await rewrite(kernel, old.artifact, old.revision, {
			'loam-app.toml': old.manifest.replace('[view]\n', `${LEVELS}\n[view]\n`),
		});
		expect(await open(kernel, old.artifact, on.revision)).toContain(NOTE);
		expect((await kept(kernel, old.instance, preview)).scope).toEqual(WORKSPACE);
		await publish(kernel, old.artifact, on.revision);
		must(await kernel.call(`${old.instance}-keep`, { text: 'mine' }));
		// The installed app is in the project, and the preview beside it is not.
		expect(await kept(kernel, old.instance)).toEqual({
			note: 'mine',
			scope: { ...WORKSPACE, project: shop },
		});
		expect(await kept(kernel, old.instance, preview)).toEqual({ note: null, scope: WORKSPACE });
	});
});

describe('D266: a preview’s call that needs a confirmation', () => {
	/** `keep`'s own lines in a manifest, for a draft that declares it otherwise. */
	const KEEP = 'description = "Keep a note."\neffects = ["store-write"]';
	const READS = 'description = "Keep a note."\neffects = ["inspect"]';
	const DESTROYS = `${KEEP}\ndestructive = true`;

	/** `installed` published and a draft over it with `keep` as `draft` declares it, its preview open; either may be left out. */
	async function both(installed: string | undefined, draft: string) {
		const seeded = await seed();
		const { kernel } = seeded;
		const made = await make(kernel, 'Pantry');
		let revision = made.revision;
		const write = async (keep: string) => {
			const next = await rewrite(kernel, made.artifact, revision, {
				'loam-app.toml': made.manifest.replace(KEEP, keep),
				'src/view.js': `// ${revision}\n`,
			});
			expect(next.report.refusals).toEqual([]);
			revision = next.revision;
		};
		if (installed !== undefined) {
			await write(installed);
			await publish(kernel, made.artifact, revision);
		}
		await write(draft);
		await open(kernel, made.artifact, revision);
		return { seeded, kernel, ...made };
	}

	const mode = async (kernel: LoamKernel, instance: string, to: 'act' | 'ask' | 'suggest') =>
		must(
			await kernel.call('autonomy-set', {
				level: 'workspace',
				instance,
				command: `${instance}-keep`,
				mode: to,
			})
		);

	/** Nothing ran and nothing waits: neither copy's store has a row, and no one is asked or offered it. */
	async function nothing({ seeded, artifact }: { seeded: SeededKernel; artifact: string }) {
		expect(await rowsOf(seeded, artifact)).toEqual([]);
		const asked = (await seeded.store?.list<{ kind: string }>(NOTIFICATION_TABLE))?.data ?? [];
		expect(asked.filter((row) => row.kind === 'confirmation')).toEqual([]);
		expect((await seeded.store?.list(SUGGESTION_TABLE))?.data ?? []).toEqual([]);
	}

	const REFUSED = {
		success: false,
		error: {
			code: 'HUMAN_REQUIRED',
			message: expect.stringContaining('which a preview cannot ask for, so nothing ran'),
			suggestion: expect.stringContaining('publish the app'),
		},
	};

	it.each([
		['the installed copy’s write, under no rule', KEEP, READS, undefined],
		['the installed copy’s write, under a rule that asks', KEEP, READS, 'ask'],
		['the installed copy’s write, under a rule that suggests', KEEP, READS, 'suggest'],
		['the installed copy, which destroys', DESTROYS, READS, 'act'],
		['its draft, which destroys', KEEP, DESTROYS, 'act'],
		['its draft, which destroys and was never published', undefined, DESTROYS, undefined],
	] as const)('is refused to an agent, for %s', async (_, installed, draft, rule) => {
		const made = await both(installed, draft);
		const { kernel, instance } = made;
		if (rule) await mode(kernel, instance, rule);
		expect(await kernel.agent.call(`${instance}-keep`, { text: 'agent' }, preview)).toMatchObject(
			REFUSED
		);
		await nothing(made);
		// Its person runs it on the stage, which asks nothing: the preview's own code runs, and no store but its own is written.
		await kernel.call(`${instance}-keep`, { text: 'person' }, preview);
		expect(await lines(kernel, made.artifact)).toEqual(['person']);
		const rows = await rowsOf(made.seeded, made.artifact);
		expect(rows.filter((row) => row.copy !== 'preview')).toEqual([]);
	});

	it('is refused to its own handler too, run for an agent outside Loam', async () => {
		const made = await both(DESTROYS, READS);
		const { kernel, instance } = made;
		const input = { name: 'keep', input: { text: 'nested' } };
		const outside = { ...preview, agent: 'loam-inbound-sketcher' };
		const answer = await kernel.agent.call(`${instance}-call`, input, outside);
		expect(answerOf(answer)).toMatchObject(REFUSED);
		await nothing(made);
		expect(await lines(kernel, made.artifact)).toEqual([]);
	});

	it('is still made when nothing asks', async () => {
		const made = await both(KEEP, KEEP);
		await mode(made.kernel, made.instance, 'act');
		must(await made.kernel.agent.call(`${made.instance}-keep`, { text: 'agent' }, preview));
		expect((await rowsOf(made.seeded, made.artifact)).map((row) => [row.copy, row.value])).toEqual([
			['preview', 'agent'],
		]);
	});

	it('leaves the installed copy’s own as they were: asked, and run once its person says so', async () => {
		const made = await both(KEEP, READS);
		await mode(made.kernel, made.instance, 'ask');
		expect(code(await made.kernel.agent.call(`${made.instance}-keep`, { text: 'agent' }))).toBe(
			'CONFIRMATION_PENDING'
		);
	});
});

describe('D266: a preview that ended while a call of its view was on its way', () => {
	it('is told of nothing opened under its name', async () => {
		const { kernel } = await seed();
		const { artifact, revision } = await make(kernel, 'Pantry', undefined, false, false);
		const told = new Set<string>();
		for (let wait = 0; wait < 60; wait++) {
			await open(kernel, artifact, revision);
			const view = kernel.previewView(artifact, WORKSPACE) as WorkerViewBroker;
			if (wait === 0)
				must((await view.call('toast-show', { message: 'open', sticky: true })) as CommandResult);
			const listing = view.call('overlay-list', {}) as Promise<
				CommandResult<{ overlays: unknown[] }>
			>;
			for (let turn = 0; turn < wait; turn++) await Promise.resolve();
			kernel.previewEnd(artifact);
			const listed = await listing;
			told.add(listed.success ? `${listed.data?.overlays.length}` : `${listed.error?.code}`);
		}
		// Refused before it was let through, told of nothing after, and told as before once it was answered.
		expect([...told].sort()).toEqual(['0', '1', 'APP_NOT_READY']);
	});
});
