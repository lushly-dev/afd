/**
 * @fileoverview P7-A4's kernel half (phase 7 specification, 3.3, 3.7, 7.2, D214, D221; step 6): `app-preview` and
 * `app-draft-log-list` on `p7-base`, whose Groceries draft the CLI's check links and whose previews run their handlers in
 * a Node handler worker (`scenarios/worker-host.ts`). The browser half, a worker app in a page, is
 * `web/test/browser/apps/worker-app.test.ts`.
 */

import type { CommandResult } from '@lushly-dev/afd-core';
import { afterEach, describe, expect, it } from 'vitest';
import { GROCERIES } from '../../scenarios/p7-drafts.js';
import { builderOptions, p5Base, p7Base, type SeededKernel } from '../../scenarios/seeds.js';
import { createWorkerLog, WORKER_LOG_LIMITS } from '../apps/worker.js';
import { replayKernel } from '../testing.js';
import { type PreviewFactsV1, previewAsks } from './preview.js';
import {
	ARTIFACT_BASELINE_TABLE,
	ARTIFACT_STORE_TABLE,
	ARTIFACT_TABLE,
	type ArtifactBaselineV1,
	type ArtifactStoreRecordV1,
	type StoredAppArtifactV1,
} from './records.js';

let seeded: SeededKernel | undefined;
afterEach(async () => {
	await seeded?.dispose();
	seeded = undefined;
});

const PROBE_MANIFEST = `manifest_version = 5
protocol = 1
afd_contract = "1.0"

[plugin]
id = "probe"
title = "Probe"
version = "0.1.0"
description = "Calls what it is told to, and says what it got."
kind = "view"
domains = ["probe"]

[view]
runtime = "worker"
handlers = "dist/handlers.js"

[[grants]]
name = "store"
reason = "Keeps a note."

[[grants]]
name = "documents"
reason = "Reads your notes."

[[commands]]
name = "probe-call"
title = "Call a command"
description = "Call one command by name and return what it answered."
effects = ["inspect"]
input_schema = { type = "object", properties = { name = { type = "string" }, input = { type = "object" } }, required = ["name"], additionalProperties = false }

[[commands]]
name = "probe-keep"
title = "Keep a note"
description = "Keep a note in the preview's store."
effects = ["store-write"]
input_schema = { type = "object", properties = { text = { type = "string" } }, required = ["text"], additionalProperties = false }

[[commands]]
name = "probe-throw"
title = "Throw"
description = "Throw, to show what a thrown handler answers."
effects = ["inspect"]
input_schema = { type = "object", properties = {}, additionalProperties = false }
`;

const PROBE_HANDLERS = `import { serveWorkerHandlers } from '@lushly-dev/loam-sdk/remote';

serveWorkerHandlers({
	async call(input, ctx) {
		const answer = await ctx.client.call(input.name, input.input ?? {});
		return { success: true, data: { answer } };
	},
	async keep(input, ctx) {
		await ctx.store.put('note', input.text);
		return { success: true, data: {} };
	},
	async throw() {
		throw new Error('secret 4242');
	},
});
`;

async function seed(): Promise<SeededKernel> {
	seeded = await p7Base();
	return seeded;
}

/** A checked Probe draft, owned by the seed's person: its id and revision. */
async function probe(kernel: SeededKernel['kernel']): Promise<{ id: string; revision: number }> {
	const created = await kernel.call<{ artifact: { id: string } }>('app-create', {
		title: 'Probe',
		headless: true,
	});
	expect(created.success, JSON.stringify(created.error)).toBe(true);
	const id = (created.data as { artifact: { id: string } }).artifact.id;
	const written = await kernel.call<{ revision: number }>('app-draft-write', {
		artifact: id,
		expectedRevision: 1,
		files: { 'loam-app.toml': PROBE_MANIFEST, 'src/handlers.js': PROBE_HANDLERS },
	});
	expect(written.success, JSON.stringify(written.error)).toBe(true);
	const checked = await kernel.call<{ report: { ok: boolean } }>('app-check', { artifact: id });
	expect(checked.data?.report.ok, JSON.stringify(checked.data)).toBe(true);
	return { id, revision: (written.data as { revision: number }).revision };
}

const answerOf = (result: CommandResult): CommandResult =>
	(result.data as { answer: CommandResult }).answer;

describe('P7-A4: worker apps and preview, in the kernel', () => {
	it('replays a preview write in each of two projects', async () => {
		seeded = await p5Base({ provider: false, builder: true });
		const { kernel, journal, deployment, ports } = seeded;
		const { id, revision } = await probe(kernel);
		for (const project of ['orchard', 'garden']) {
			expect((await kernel.call('project-create', { name: project })).success).toBe(true);
			expect((await kernel.call('scope-set', { project })).success).toBe(true);
			expect((await kernel.call('app-preview', { artifact: id, revision })).success).toBe(true);
			expect(await kernel.call('probe-keep', { text: project }, { copy: 'preview' })).toMatchObject(
				{ success: true }
			);
			kernel.previewEnd(id);
		}
		const entries = await journal.read();
		const { appCheck } = await builderOptions();
		const { report } = await replayKernel(entries, { deployment, ports, appCheck });
		expect(report.diverged, JSON.stringify(report)).toBe(false);
		expect(entries.filter((e) => e.command === 'probe-keep').map((e) => e.context?.copy)).toEqual([
			'preview',
			'preview',
		]);
	});

	it('replays an agent preview call that invokes another command in the draft', async () => {
		seeded = await p5Base({ provider: false, builder: true });
		const { kernel, journal, deployment, ports } = seeded;
		const { id, revision } = await probe(kernel);
		expect((await kernel.call('app-preview', { artifact: id, revision })).success).toBe(true);
		const outer = await kernel.agent.call('probe-call', { name: 'throw' }, { copy: 'preview' });
		expect(answerOf(outer).error?.code).toBe('HANDLER_THREW');
		const { appCheck } = await builderOptions();
		const { report } = await replayKernel(await journal.read(), { deployment, ports, appCheck });
		expect(report.diverged, JSON.stringify(report)).toBe(false);
	});

	it('P7-A4: a preview runs its own commands, named without the domain from a handler, on its own store namespace (artifact, person, preview)', async () => {
		const { kernel, store } = await seed();
		const opened = await kernel.call('app-preview', {
			artifact: GROCERIES.id,
			revision: GROCERIES.revision,
		});
		expect(opened).toMatchObject({ success: true, data: { instance: 'groceries' } });
		expect(
			await kernel.call('groceries-item-add', { name: 'Oats' }, { copy: 'preview' })
		).toMatchObject({ success: true, data: { item: { name: 'Oats' } } });
		const rows = (await store?.list<ArtifactStoreRecordV1>(ARTIFACT_STORE_TABLE))?.data ?? [];
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({
			workspace: 'personal',
			artifact: GROCERIES.id,
			person: GROCERIES.owner,
			copy: 'preview',
			key: 'items',
			value: [{ name: 'Oats' }],
		});
		// Not by name from anywhere else: the preview's commands are in no registry a call by name reaches (7.2).
		expect((await kernel.call('groceries-item-list', {})).error?.code).toBe('COMMAND_NOT_FOUND');
	});

	it('P7-A4: a write ends the running preview, its commands and its console', async () => {
		const { kernel } = await seed();
		await kernel.call('app-preview', { artifact: GROCERIES.id, revision: GROCERIES.revision });
		await kernel.call('groceries-item-add', { name: 'Oats' }, { copy: 'preview' });
		const written = await kernel.call('app-draft-write', {
			artifact: GROCERIES.id,
			expectedRevision: GROCERIES.revision,
			files: { 'README.md': '# Groceries\n' },
		});
		expect(written.success, JSON.stringify(written.error)).toBe(true);
		expect((await kernel.call('groceries-item-list', {}, { copy: 'preview' })).error?.code).toBe(
			'COMMAND_NOT_FOUND'
		);
		expect(await kernel.call('app-draft-log-list', { artifact: GROCERIES.id })).toMatchObject({
			success: true,
			data: { entries: [] },
		});
		// And the written revision has no passing check, so it cannot open (section 6).
		expect(
			(
				await kernel.call('app-preview', {
					artifact: GROCERIES.id,
					revision: GROCERIES.revision + 1,
				})
			).error?.code
		).toBe('APP_CHECK_FAILED');
	});

	it('P7-A4 (T11): deleting the artifact deletes its preview store and every baseline of it', async () => {
		const { kernel, store } = await seed();
		const { id, revision } = await probe(kernel);
		expect((await kernel.call('app-preview', { artifact: id, revision })).success).toBe(true);
		expect((await kernel.call('probe-keep', { text: 'kept' }, { copy: 'preview' })).success).toBe(
			true
		);
		expect(
			(await store?.list<ArtifactStoreRecordV1>(ARTIFACT_STORE_TABLE))?.data.filter(
				(row) => row.artifact === id
			)
		).toHaveLength(1);
		expect(
			(await store?.list<ArtifactBaselineV1>(ARTIFACT_BASELINE_TABLE))?.data.filter(
				(row) => row.artifact === id
			)
		).toHaveLength(1);
		expect((await kernel.call('app-artifact-delete', { artifact: id })).success).toBe(true);
		expect(
			(await store?.list<ArtifactBaselineV1>(ARTIFACT_BASELINE_TABLE))?.data.filter(
				(row) => row.artifact === id
			)
		).toEqual([]);
		expect(
			(await store?.list<ArtifactStoreRecordV1>(ARTIFACT_STORE_TABLE))?.data.filter(
				(row) => row.artifact === id
			)
		).toEqual([]);
		expect(
			(await kernel.call('probe-call', { name: 'scope-get' }, { copy: 'preview' })).error?.code
		).toBe('COMMAND_NOT_FOUND');
	});

	it('P7-A4 (D214): a confirmed preview reaches no document, project or event, and writes no setting, whatever its grants', async () => {
		const { kernel } = await seed();
		const { id, revision } = await probe(kernel);
		await kernel.call('app-preview', { artifact: id, revision });
		for (const name of [
			'document-list',
			'document-get',
			// Phase 7's 13.1: a kit document's content, read or written.
			'document-content-get',
			'document-content-set',
			'project-list',
			'event-list',
			'setting-set',
			'setting-reset',
		]) {
			const result = await kernel.call('probe-call', { name }, { copy: 'preview' });
			expect(answerOf(result).error, name).toMatchObject({
				code: 'APP_PREVIEW_GRANT_REFUSED',
				suggestion: expect.stringContaining('app-publish'),
			});
		}
		// A full own name from the handler is a shell command's, which no grant names (the owner's routing, #4501).
		expect(
			answerOf(await kernel.call('probe-call', { name: 'probe-throw' }, { copy: 'preview' })).error
				?.code
		).toBe('CALL_NOT_GRANTED');
		expect(
			answerOf(await kernel.call('probe-call', { name: 'throw' }, { copy: 'preview' })).error?.code
		).toBe('HANDLER_THREW');
	});

	it("P7-A4: an agent's preview, its baseline matched, opens unconfirmed and may call only 3.7's allow-list", async () => {
		const { kernel } = await seed();
		const { id, revision } = await probe(kernel);
		// The person's own preview confirms it and sets the baseline.
		expect((await kernel.call('app-preview', { artifact: id, revision })).success).toBe(true);
		const baselineOf = async () =>
			(await seeded?.store?.list<ArtifactBaselineV1>(ARTIFACT_BASELINE_TABLE))?.data.filter(
				(row) => row.artifact === id
			);
		const before = await baselineOf();
		expect(before).toHaveLength(1);
		// The agent's, with the same grants and commands in an untainted session, runs unasked, unconfirmed.
		const agent = await kernel.agent.call('app-preview', { artifact: id, revision });
		expect(agent, JSON.stringify(agent.error)).toMatchObject({ success: true });
		// And sets nothing: only a confirmation sets the baseline (3.7).
		expect(await baselineOf()).toEqual(before);
		expect(
			answerOf(await kernel.call('probe-call', { name: 'scope-get' }, { copy: 'preview' })).success
		).toBe(true);
		expect(
			answerOf(
				await kernel.call(
					'probe-call',
					{ name: 'notification-push', input: { title: 'Hi' } },
					{ copy: 'preview' }
				)
			).error
		).toMatchObject({
			code: 'APP_PREVIEW_UNCONFIRMED',
			suggestion: expect.stringContaining('Confirm'),
		});
	});

	it('P7-A4: a thrown handler answers only that it threw; its text goes to the console', async () => {
		const { kernel } = await seed();
		const { id, revision } = await probe(kernel);
		await kernel.call('app-preview', { artifact: id, revision });
		const thrown = await kernel.call('probe-throw', {}, { copy: 'preview' });
		expect(thrown.error?.code).toBe('HANDLER_THREW');
		expect(JSON.stringify(thrown)).not.toContain('4242');
		const log = await kernel.call<{ entries: Array<{ level: string; text: string }> }>(
			'app-draft-log-list',
			{ artifact: id }
		);
		expect(log.data?.entries.at(-1)).toMatchObject({
			level: 'error',
			text: expect.stringContaining('secret 4242'),
		});
	});

	it('P7-A4 (T8): an artifact whose id a loaded app holds is refused, and the loaded app is untouched', async () => {
		const { kernel, store } = await seed();
		const row = (await store?.get<StoredAppArtifactV1>(
			ARTIFACT_TABLE,
			GROCERIES.id
		)) as StoredAppArtifactV1;
		const clash: StoredAppArtifactV1 = {
			...row,
			id: 'art_clashaaaaaaaaaaaaaaa',
			instance: 'console',
		};
		await store?.create(ARTIFACT_TABLE, clash as never);
		const refused = await kernel.call('app-preview', {
			artifact: clash.id,
			revision: clash.revision,
		});
		expect(refused.error).toMatchObject({
			code: 'APP_INSTANCE_CONFLICT',
			suggestion: expect.stringContaining('Rename'),
		});
		expect((await kernel.call('console-ping', {})).success).toBe(true);
	});

	it('P7-A4 (D221): a checked artifact that is not a worker view never loads: APP_RUNTIME_REFUSED', async () => {
		const { kernel, store } = await seed();
		const row = (await store?.get<StoredAppArtifactV1>(
			ARTIFACT_TABLE,
			GROCERIES.id
		)) as StoredAppArtifactV1;
		const manifest = row.check?.manifest as { plugin: Record<string, unknown> };
		const native: StoredAppArtifactV1 = {
			...row,
			id: 'art_nativeaaaaaaaaaaaaaa',
			instance: 'nativeish',
			check: {
				...(row.check as NonNullable<StoredAppArtifactV1['check']>),
				manifest: {
					...manifest,
					plugin: { ...manifest.plugin, id: 'nativeish', domains: ['nativeish'], kind: 'native' },
				},
			},
		};
		await store?.create(ARTIFACT_TABLE, native as never);
		const refused = await kernel.call('app-preview', {
			artifact: native.id,
			revision: native.revision,
		});
		expect(refused.error?.code).toBe('APP_RUNTIME_REFUSED');
	});

	it('P7-A4: app-preview refuses a stale revision before its check is read', async () => {
		const { kernel } = await seed();
		const stale = await kernel.call('app-preview', {
			artifact: GROCERIES.id,
			revision: GROCERIES.revision - 1,
		});
		expect(stale.error).toMatchObject({
			code: 'APP_REVISION_CONFLICT',
			suggestion: expect.stringContaining('app-check'),
		});
	});
});

describe("P7-A4: 3.7's baseline", () => {
	const facts = (grants: string[], digest = 'a'): PreviewFactsV1 => ({
		grants: grants.map((name) => ({ name, reason: 'r' })),
		commands: [{ name: 'x-run' }],
		digest,
	});
	const baseline = (grants: string[], digest = 'a'): ArtifactBaselineV1 => ({
		id: 'b',
		workspace: 'personal',
		artifact: 'art_x',
		person: 'ada',
		grants,
		commands: ['x-run'],
		digest,
		at: 0,
	});

	it('P7-A4: asks with no baseline, or grants or commands that differ from it', () => {
		expect(previewAsks(facts(['store']), undefined, false)).toBe('baseline');
		expect(previewAsks(facts(['store', 'documents']), baseline(['store']), false)).toBe('baseline');
		expect(
			previewAsks(
				{ ...facts(['store']), commands: [{ name: 'x-other' }] },
				baseline(['store']),
				false
			)
		).toBe('baseline');
		expect(previewAsks(facts(['store']), baseline(['store']), false)).toBeUndefined();
	});

	it('P7-A4: in a tainted session, asks for changed code only under a grant beyond store, clock and random', () => {
		expect(
			previewAsks(facts(['store', 'clock'], 'b'), baseline(['store', 'clock']), true)
		).toBeUndefined();
		expect(
			previewAsks(facts(['store', 'documents'], 'b'), baseline(['store', 'documents']), true)
		).toBe('code');
		expect(previewAsks(facts(['documents'], 'b'), baseline(['documents']), false)).toBeUndefined();
		expect(previewAsks(facts(['documents']), baseline(['documents']), true)).toBeUndefined();
	});
});

describe("P7-A4: the broker's log limits (3.3), whatever the SDK does", () => {
	it('P7-A4: cuts a line past 2,000 characters, drops past 20 a second and counts them, keeps the last 200', () => {
		let now = 0;
		const log = createWorkerLog({ now: () => now, keep: () => true });
		log.push({ level: 'info', text: 'x'.repeat(WORKER_LOG_LIMITS.lineLength + 50) });
		expect(log.list()[0]?.text).toHaveLength(WORKER_LOG_LIMITS.lineLength);
		for (let i = 0; i < 30; i++) log.push({ level: 'info', text: `line ${i}` });
		expect(log.list()).toHaveLength(WORKER_LOG_LIMITS.perSecond);
		expect(log.dropped()).toBe(11);
		for (let second = 1; second <= 20; second++) {
			now = second * 1000;
			for (let i = 0; i < 20; i++) log.push({ level: 'warn', text: `s${second} ${i}` });
		}
		expect(log.list()).toHaveLength(WORKER_LOG_LIMITS.kept);
		expect(log.list().at(-1)?.text).toBe('s20 19');
		// Not JSON lines of any other shape: a malformed line is no entry.
		log.push('not a line');
		log.push({ level: 'shout', text: 'x' });
		expect(log.list().at(-1)?.text).toBe('s20 19');
	});

	it('P7-A4: keeps nothing outside a preview', () => {
		const log = createWorkerLog({ now: () => 0, keep: () => false });
		log.push({ level: 'info', text: 'hello' });
		expect(log.list()).toEqual([]);
	});
});

describe("P7-A4: step 6's review", () => {
	it('P7-A4: a preview names only its own instance in app-selection-get, app-selection-set and app-route-set', async () => {
		const { kernel } = await seed();
		const { id, revision } = await probe(kernel);
		await kernel.call('app-preview', { artifact: id, revision });
		for (const name of ['app-selection-get', 'app-selection-set', 'app-route-set']) {
			const result = await kernel.call(
				'probe-call',
				{ name, input: { instance: 'console', selection: null, path: '' } },
				{ copy: 'preview' }
			);
			expect(answerOf(result).error, name).toMatchObject({ code: 'CALL_NOT_GRANTED' });
		}
		const own = await kernel.call(
			'probe-call',
			{ name: 'app-selection-get', input: { instance: 'probe' } },
			{ copy: 'preview' }
		);
		expect(answerOf(own).error?.code).not.toBe('CALL_NOT_GRANTED');
	});

	it("P7-A4: an agent's call of a preview's mutation is bounded as a mutation, not acted as a read", async () => {
		const { kernel } = await seed();
		expect(
			(await kernel.call('app-preview', { artifact: GROCERIES.id, revision: GROCERIES.revision }))
				.success
		).toBe(true);
		const asked = await kernel.agent.call(
			'groceries-item-add',
			{ name: 'Oats' },
			{ copy: 'preview' }
		);
		// It would ask, which a preview's call cannot (5.5): refused, where a read runs.
		expect(asked.error?.code, JSON.stringify(asked)).toBe('HUMAN_REQUIRED');
		expect((await kernel.agent.call('groceries-item-list', {}, { copy: 'preview' })).success).toBe(
			true
		);
	});

	it("P7-A4: an agent reads a preview confirmation's grant and command names, never the draft's reasons and titles", async () => {
		const { kernel } = await seed();
		const { id, revision } = await probe(kernel);
		const asked = await kernel.agent.call('app-preview', { artifact: id, revision });
		expect(asked.error?.code).toBe('CONFIRMATION_PENDING');
		type Listed = {
			notifications: Array<{
				confirmation?: {
					grants?: Array<{ name: string; reason?: string }>;
					commands?: Array<{ name: string; title?: string }>;
				};
			}>;
		};
		const input = { kind: 'confirmation', limit: 1 };
		const agent = (await kernel.agent.call<Listed>('notification-list', input)).data
			?.notifications[0]?.confirmation;
		expect(agent?.grants).toEqual([{ name: 'store' }, { name: 'documents' }]);
		expect(JSON.stringify(agent?.commands)).not.toContain('Call a command');
		expect(agent?.commands?.map((command) => command.name)).toContain('probe-call');
		const person = (await kernel.call<Listed>('notification-list', input)).data?.notifications[0]
			?.confirmation;
		expect(person?.grants?.[0]).toEqual({ name: 'store', reason: 'Keeps a note.' });
	});

	it('P7-A4: a preview whose artifact another kernel wrote or deleted ends at its next call', async () => {
		const { kernel, store } = await seed();
		await kernel.call('app-preview', { artifact: GROCERIES.id, revision: GROCERIES.revision });
		const row = (await store?.get<StoredAppArtifactV1>(
			ARTIFACT_TABLE,
			GROCERIES.id
		)) as StoredAppArtifactV1;
		// As another tab's write leaves it: the next revision, which this kernel never saw written.
		const path = `/${ARTIFACT_TABLE}/${encodeURIComponent(row.id)}`;
		await store?.batch([
			{ method: 'DELETE', path },
			{ method: 'PUT', path, body: { ...row, revision: row.revision + 1 } },
		]);
		expect(
			(await kernel.call('groceries-item-add', { name: 'Oats' }, { copy: 'preview' })).error?.code
		).toBe('APP_NOT_READY');
		expect(
			(await store?.list<ArtifactStoreRecordV1>(ARTIFACT_STORE_TABLE))?.data.filter(
				(each) => each.artifact === GROCERIES.id
			)
		).toEqual([]);
		expect((await kernel.call('groceries-item-list', {}, { copy: 'preview' })).error?.code).toBe(
			'COMMAND_NOT_FOUND'
		);
	});

	it("P7-A4: a second artifact's preview whose domain an open preview holds is refused, and the open one still runs", async () => {
		const { kernel, store } = await seed();
		const row = (await store?.get<StoredAppArtifactV1>(
			ARTIFACT_TABLE,
			GROCERIES.id
		)) as StoredAppArtifactV1;
		const twin: StoredAppArtifactV1 = {
			...row,
			id: 'art_twinaaaaaaaaaaaaaaaa',
			instance: 'groceries2',
		};
		await store?.create(ARTIFACT_TABLE, twin as never);
		await kernel.call('app-preview', { artifact: GROCERIES.id, revision: GROCERIES.revision });
		const refused = await kernel.call('app-preview', {
			artifact: twin.id,
			revision: twin.revision,
		});
		expect(refused.error).toMatchObject({
			code: 'APP_INSTANCE_CONFLICT',
			suggestion: expect.stringContaining('Rename'),
		});
		expect(
			(await kernel.call('groceries-item-add', { name: 'Oats' }, { copy: 'preview' })).success
		).toBe(true);
	});

	it("P7-A4: an agent's first preview asks, sets no baseline while it waits, and the person's confirmation sets it", async () => {
		const { kernel, store } = await seed();
		const { id, revision } = await probe(kernel);
		const baselines = async () =>
			(await store?.list<ArtifactBaselineV1>(ARTIFACT_BASELINE_TABLE))?.data.filter(
				(row) => row.artifact === id
			);
		const asked = await kernel.agent.call('app-preview', { artifact: id, revision });
		expect(asked.error?.code).toBe('CONFIRMATION_PENDING');
		expect(await baselines()).toEqual([]);
		const listed = await kernel.call<{ notifications: Array<{ id: string }> }>(
			'notification-list',
			{ kind: 'confirmation', limit: 1 }
		);
		const notification = listed.data?.notifications[0]?.id as string;
		const acted = await kernel.call('notification-act', { notification, answer: 'confirm' });
		expect(acted, JSON.stringify(acted.error)).toMatchObject({
			success: true,
			data: { state: 'confirmed' },
		});
		expect(await baselines()).toMatchObject([{ grants: ['store', 'documents'] }]);
	});

	it('P7-A4: a preview whose start is refused sets no baseline', async () => {
		const { kernel, store } = await seed();
		const row = (await store?.get<StoredAppArtifactV1>(
			ARTIFACT_TABLE,
			GROCERIES.id
		)) as StoredAppArtifactV1;
		const manifest = row.check?.manifest as { plugin: Record<string, unknown> };
		// Not a worker view (D221): checked, owned and the person's own call, so only the start refuses it.
		const native: StoredAppArtifactV1 = {
			...row,
			id: 'art_refusedbbbbbbbbbbbbb',
			instance: 'nativeone',
			check: {
				...(row.check as NonNullable<StoredAppArtifactV1['check']>),
				manifest: {
					...manifest,
					plugin: { ...manifest.plugin, id: 'nativeone', domains: ['nativeone'], kind: 'native' },
				},
			},
		};
		await store?.create(ARTIFACT_TABLE, native as never);
		const refused = await kernel.call('app-preview', {
			artifact: native.id,
			revision: native.revision,
		});
		expect(refused.error).toMatchObject({ code: 'APP_RUNTIME_REFUSED' });
		expect(
			(await store?.list<ArtifactBaselineV1>(ARTIFACT_BASELINE_TABLE))?.data.filter(
				(each) => each.artifact === native.id
			)
		).toEqual([]);
	});
});

describe("Phase 7 step 7: the stage's seam on the kernel (7.2)", () => {
	it("Phase 7 step 7 (7.2): previewView answers the stage's view or why not, and previewEnd ends the preview as leaving the builder does", async () => {
		const { kernel } = await seed();
		const scope = { workspace: 'personal' };
		const why = (answer: ReturnType<typeof kernel.previewView>) =>
			answer && 'success' in answer ? answer.error?.code : answer;
		expect(why(kernel.previewView(GROCERIES.id, scope))).toBe('APP_NOT_READY');
		await kernel.call('app-preview', { artifact: GROCERIES.id, revision: GROCERIES.revision });
		// Groceries is headless: the stage's console runs, its View tab never shows.
		expect(why(kernel.previewView(GROCERIES.id, scope))).toBe('VIEW_RESOURCE_UNAVAILABLE');
		expect((await kernel.call('groceries-item-list', {}, { copy: 'preview' })).success).toBe(true);
		kernel.previewEnd(GROCERIES.id);
		expect((await kernel.call('groceries-item-list', {}, { copy: 'preview' })).error?.code).toBe(
			'COMMAND_NOT_FOUND'
		);
		expect(why(kernel.previewView(GROCERIES.id, scope))).toBe('APP_NOT_READY');
		// Ending what is not open is nothing.
		kernel.previewEnd(GROCERIES.id);
	});

	it("Phase 7 step 7 (7.2): previewView tells the stage an agent's unconfirmed preview replaced the person's, before whether it has a view", async () => {
		const { kernel } = await seed();
		const scope = { workspace: 'personal' };
		const { id, revision } = await probe(kernel);
		expect((await kernel.call('app-preview', { artifact: id, revision })).success).toBe(true);
		const why = () => {
			const answer = kernel.previewView(id, scope);
			return answer && 'success' in answer ? answer.error?.code : answer;
		};
		// Probe is headless: the person's confirmed copy has no view.
		expect(why()).toBe('VIEW_RESOURCE_UNAVAILABLE');
		// The agent's, its baseline matched, replaces it unconfirmed (3.7), which the stage must hear as not its own.
		expect((await kernel.agent.call('app-preview', { artifact: id, revision })).success).toBe(true);
		expect(why()).toBe('APP_PREVIEW_UNCONFIRMED');
	});
});
