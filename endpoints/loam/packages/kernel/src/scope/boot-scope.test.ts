import { readFileSync } from 'node:fs';
import { MockAuthAdapter } from '@lushly-dev/afd-auth';
import { type JournalEntry, MemoryJournalSink } from '@lushly-dev/afd-core';
import { type BootProjectionV2, readBoot } from '@lushly-dev/loam-manifest';
import { MemoryAdapter } from '@lushly-dev/local-db';
import { expect, it, vi } from 'vitest';
import { createKernel } from '../kernel.js';
import {
	createFixedEnvironment,
	createScopedWorkspace,
	createSteppingClock,
	documentsDeployment,
	documentsPorts,
	replayKernel,
	scopedDeployment,
	scopedPorts,
} from '../testing.js';

const reload = () => ({
	auth: new MockAuthAdapter(),
	clock: createSteppingClock(Date.UTC(2026, 0, 2)),
});

it('P2-E8: replays document-open before chrome starts, with Atlas in the URL over saved Beacon', async () => {
	const store = new MemoryAdapter();
	const journal = new MemoryJournalSink();
	const documents = () => ({ deployment: documentsDeployment(), ports: documentsPorts() });
	const first = await createScopedWorkspace({ store, journal, ...documents() });
	const note = await first.kernel.call<{ id: string }>(
		'document-create',
		{ type: 'probe', title: 'N' },
		{ scope: first.scopes.atlas }
	);
	await first.kernel.call('scope-set', { project: 'beacon' });
	await first.kernel.dispose();
	const count = (await journal.read()).length;
	const second = await createScopedWorkspace({
		store,
		journal,
		...documents(),
		...reload(),
		initialScope: { project: 'atlas' },
	});
	const opened = await second.kernel.call('document-open', { document: note.data?.id });
	await second.kernel.dispose();
	expect(opened.success).toBe(true);
	expect(opened.data).not.toHaveProperty('scope');
	const entries = await journal.read();
	const { report } = await replayKernel(entries, documents());
	expect(report.entries.filter((entry) => entry.status !== 'same')).toEqual([]);
	expect(entries[count]).toMatchObject({
		command: 'scope-boot',
		result: { data: { previous: first.scopes.beacon.project, scope: first.scopes.atlas } },
	});
});

it('P2-E8: replays the pre-6412 reload with only the chrome switch', async () => {
	// Captured at 3bbd09253. The second page saw Atlas before the chrome journaled scope-set.
	const old: JournalEntry[] = JSON.parse(
		readFileSync(new URL('../../test/fixtures/pre-6412.json', import.meta.url), 'utf8')
	);
	const { report } = await replayKernel(old, {
		deployment: scopedDeployment(),
		ports: scopedPorts(),
	});
	expect(report.entries.map(({ command, status }) => [command, status])).toEqual([
		['workspace-deployment-apply', 'same'],
		['project-create', 'same'],
		['scope-set', 'same'],
	]);
});

async function savedBeacon() {
	const { store, journal, kernel, scopes } = await createScopedWorkspace();
	await kernel.call('scope-set', { project: 'beacon' });
	await kernel.dispose();
	return { store, journal, scopes, count: (await journal.read()).length };
}

function split(
	{ store, journal }: Pick<Awaited<ReturnType<typeof savedBeacon>>, 'store' | 'journal'>,
	initialScope?: { project: string | null }
) {
	return createKernel({
		store,
		journal,
		storeKind: 'memory',
		host: 'test',
		environment: createFixedEnvironment(),
		...reload(),
		boot: readBoot(scopedDeployment()) as BootProjectionV2,
		appsLoader: async () => ({ deployment: scopedDeployment(), ports: scopedPorts() }),
		initialScope,
	});
}

it('P2-E8: records the workspace once before the first read, even with deferred apps', async () => {
	const saved = await savedBeacon();
	const kernel = await split(saved, { project: null });
	expect((await saved.journal.read()).slice(saved.count)).toMatchObject([
		{
			command: 'scope-boot',
			result: { data: { previous: saved.scopes.beacon.project, scope: { workspace: 'personal' } } },
		},
	]);
	expect((await kernel.call('scope-get')).data).toMatchObject({ project: null, pending: false });
	await kernel.startApps();
	await kernel.dispose();
	const entries = await saved.journal.read();
	expect(entries.slice(saved.count).filter((e) => e.command.startsWith('scope-'))).toHaveLength(1);
	expect(
		(await replayKernel(entries, { deployment: scopedDeployment(), ports: scopedPorts() })).report
			.diverged
	).toBe(false);
});

it('P2-E8: absent, matching, missing and refused URL projects leave the record and journal alone', async () => {
	const saved = await savedBeacon();
	for (const project of [undefined, 'beacon', 'nowhere', 'citadel']) {
		const kernel = await split(saved, project ? { project } : undefined);
		expect((await kernel.call('scope-get')).data).toMatchObject({
			scope: saved.scopes.beacon,
			pending: false,
		});
		await kernel.dispose();
		expect(await saved.journal.read()).toHaveLength(saved.count);
	}
});

it('P2-E8: refuses to start or overwrite the saved scope if the journal rejects the switch', async () => {
	const saved = await savedBeacon();
	vi.spyOn(saved.journal, 'append').mockRejectedValueOnce(new Error('offline'));
	await expect(split(saved, { project: 'atlas' })).rejects.toThrow('Could not journal');
	const kernel = await split(saved);
	expect((await kernel.call('scope-get')).data).toMatchObject({ scope: saved.scopes.beacon });
	await kernel.dispose();
	expect(await saved.journal.read()).toHaveLength(saved.count);
});

it('P2-E8: reports a failed store write before handing out a kernel', async () => {
	const saved = await savedBeacon();
	vi.spyOn(saved.store, 'batch').mockRejectedValue(new Error('offline'));
	vi.spyOn(saved.store, 'update').mockRejectedValue(new Error('offline'));
	await expect(split(saved, { project: 'atlas' })).rejects.toThrow('Could not save');
	expect((await saved.journal.read()).slice(saved.count)).toMatchObject([
		{ command: 'scope-boot' },
	]);
});

it('P2-E8: settles saved apps at the workspace when a reload cannot enter the project', async () => {
	for (const instance of ['tasks', 'dual']) {
		const { store, journal, kernel } = await createScopedWorkspace();
		await kernel.call('auth-sign-in', {
			method: 'credentials',
			email: 'someone@example.com',
			password: 'x',
		});
		expect((await kernel.call('scope-set', { project: 'citadel', app: instance })).success).toBe(
			true
		);
		expect((await kernel.call('app-route-set', { instance, path: 'item' })).success).toBe(true);
		await kernel.dispose();
		const count = (await journal.read()).length;
		const next = await split({ store, journal }, undefined);
		await next.startApps();
		const main = (await next.call('section-get')).data;
		expect(main).toMatchObject({ active: instance === 'dual' ? instance : null, path: '' });
		expect((await next.call('scope-get')).data).toMatchObject({ pending: true });
		await next.dispose();
		const entries = await journal.read();
		expect(entries.slice(count).filter((e) => e.command.startsWith('scope-'))).toHaveLength(0);
		const replay = await replayKernel(entries, {
			deployment: scopedDeployment(),
			ports: scopedPorts(),
			keep: true,
		});
		try {
			expect(replay.report.diverged).toBe(false);
			expect((await replay.kernel?.call('section-get'))?.data).toEqual(main);
		} finally {
			await replay.kernel?.dispose();
		}
	}
});
