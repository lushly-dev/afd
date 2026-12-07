/**
 * @fileoverview P7-A9 (phase 7 specification, section 12; step 8): `app-usage-get` on `p7-base`, its Groceries draft
 * published to the person and so installed. The person's own top-level calls of an app's commands, per command and
 * surface (palette, copilot, console, view), with failures, read from the journal and keyed by scope (D218).
 */

import { afterEach, describe, expect, it } from 'vitest';
import { GROCERIES } from '../../scenarios/p7-drafts.js';
import {
	P4_PROJECTS,
	P5_RESTRICTED_PROJECT,
	p7Base,
	type SeededKernel,
} from '../../scenarios/seeds.js';

let seeded: SeededKernel | undefined;
afterEach(async () => {
	await seeded?.dispose();
	seeded = undefined;
});

interface UsageV1 {
	since: string;
	rows: Array<{ command: string; surface: string; calls: number; failures: number }>;
}

/** `p7-base`, its Groceries draft published at revision 3 and so installed for its owner. */
async function installed(): Promise<SeededKernel> {
	seeded = await p7Base();
	const published = await seeded.kernel.call('app-publish', {
		artifact: GROCERIES.id,
		revision: GROCERIES.revision,
		changelog: 'First list.',
	});
	expect(published.success, JSON.stringify(published.error)).toBe(true);
	return seeded;
}

async function usage(seededKernel: SeededKernel, input: Record<string, unknown> = {}) {
	const got = await seededKernel.kernel.call<UsageV1>('app-usage-get', {
		instance: 'groceries',
		...input,
	});
	expect(got.success, JSON.stringify(got.error)).toBe(true);
	return got.data as UsageV1;
}

const WS = { workspace: 'personal' } as const;

describe('P7-A9: usage by command and surface', () => {
	it('P7-A9: counts the palette, copilot, console and view calls of each command apart, with their failures', async () => {
		const made = await installed();
		const { kernel } = made;
		expect((await kernel.call('groceries-item-add', { name: 'Oats' })).success).toBe(true);
		// A call its handler answered with a failure is a call, and a failure (section 12). Groceries' handlers never
		// fail, and an input its schema refuses is not journaled, so the journal is given one as the kernel writes it.
		const added = (await made.journal.read()).find(
			(entry) => entry.command === 'groceries-item-add'
		);
		if (!added) throw new Error('no groceries-item-add entry');
		const { seq: _seq, ...record } = added;
		await made.journal.append({
			...record,
			result: {
				success: false,
				error: { code: 'STORE_QUOTA_EXCEEDED', message: 'Full', suggestion: 'Remove items' },
			},
		} as never);
		expect((await kernel.agent.call('groceries-item-add', { name: 'Rice' })).success).toBe(true);
		expect((await kernel.call('groceries-item-list', {}, { surface: 'console' })).success).toBe(
			true
		);
		const worker = kernel.appPort('groceries').surface({ scope: WS }).worker;
		expect(worker).toBeDefined();
		const fromView = await worker?.call('item-list', {});
		expect(fromView?.success, JSON.stringify(fromView?.error)).toBe(true);

		const { rows } = await usage(made);
		expect(rows).toEqual([
			{ command: 'groceries-item-add', surface: 'palette', calls: 2, failures: 1 },
			{ command: 'groceries-item-add', surface: 'copilot', calls: 1, failures: 0 },
			{ command: 'groceries-item-list', surface: 'console', calls: 1, failures: 0 },
			{ command: 'groceries-item-list', surface: 'view', calls: 1, failures: 0 },
		]);
	});

	it("P7-A9: counts only the caller's own calls, never another person's", async () => {
		const made = await installed();
		expect((await made.kernel.call('groceries-item-add', { name: 'Oats' })).success).toBe(true);
		const mine = (await made.journal.read()).find(
			(entry) => entry.command === 'groceries-item-add'
		);
		expect(mine).toBeDefined();
		if (!mine) return;
		// The same call, as another person of the workspace made it: a human, and an agent acting for them.
		const { seq: _seq, ...record } = mine;
		await made.journal.append({
			...record,
			actor: { kind: 'human', id: 'mock-user-bea@example.com' },
		} as never);
		await made.journal.append({
			...record,
			contextDigest: { ...record.contextDigest, interface: 'agent' },
			actor: { kind: 'agent', id: 'shell-agent', onBehalfOf: 'mock-user-bea@example.com' },
		} as never);
		expect((await usage(made)).rows).toEqual([
			{ command: 'groceries-item-add', surface: 'palette', calls: 1, failures: 0 },
		]);
	});

	it("P7-A9: keys usage by scope (D218): a project app's calls in one project never show in another or at the workspace", async () => {
		const made = await installed();
		const [atlas, beacon] = P4_PROJECTS.map((project) => project.id) as [string, string];
		const at = (project: string) => ({ scope: { workspace: 'personal' as const, project } });
		const rowsAt = async (options: Parameters<typeof made.kernel.call>[2]) =>
			(await made.kernel.call<UsageV1>('app-usage-get', { instance: 'hello' }, options)).data?.rows;
		// What one more call in Atlas changes is what is asserted, whatever the seed called before.
		const before = {
			atlas: (await rowsAt(at(atlas)))?.[0]?.calls ?? 0,
			beacon: await rowsAt(at(beacon)),
			workspace: await rowsAt({ scope: 'workspace' }),
		};
		expect(
			(await made.kernel.call('hello-list', {}, at(atlas))).success,
			'hello is a project app'
		).toBe(true);
		expect(await rowsAt(at(atlas))).toEqual([
			{ command: 'hello-list', surface: 'palette', calls: before.atlas + 1, failures: 0 },
		]);
		expect(await rowsAt(at(beacon))).toEqual(before.beacon);
		expect(await rowsAt({ scope: 'workspace' })).toEqual(before.workspace);
	});

	it("P7-A9: a workspace-only app's calls, all at the workspace, count from any of its projects", async () => {
		const made = await installed();
		expect((await made.kernel.call('groceries-item-add', { name: 'Oats' })).success).toBe(true);
		const project = P4_PROJECTS[0]?.id as string;
		const inProject = await made.kernel.call<UsageV1>(
			'app-usage-get',
			{ instance: 'groceries' },
			{ scope: { workspace: 'personal', project } }
		);
		expect(inProject.data?.rows).toEqual([
			{ command: 'groceries-item-add', surface: 'palette', calls: 1, failures: 0 },
		]);
	});

	it('P7-A9: a project the caller may not enter is refused as a missing one, so its usage never shows (D218)', async () => {
		const made = await installed();
		const refused = await made.kernel.call(
			'app-usage-get',
			{ instance: 'groceries' },
			{ scope: { workspace: 'personal', project: P5_RESTRICTED_PROJECT.id } }
		);
		expect(refused.success).toBe(false);
		expect(refused.error?.code).toBe('PROJECT_NOT_FOUND');
	});

	it("P7-A9: counts the shell's own commands journaled with the instance as none of the app's", async () => {
		const made = await installed();
		const refreshed = await made.kernel.call('app-instance-refresh', { instance: 'mailfix' });
		expect(refreshed.success, JSON.stringify(refreshed.error)).toBe(true);
		const journaled = (await made.journal.read()).filter(
			(entry) => entry.command === 'app-instance-refresh'
		);
		expect(journaled.some((entry) => entry.context?.instance === 'mailfix')).toBe(true);
		const rows =
			(await made.kernel.call<UsageV1>('app-usage-get', { instance: 'mailfix' })).data?.rows ?? [];
		expect(rows.map((row) => row.command)).not.toContain('app-instance-refresh');
	});

	it('P7-A9: counts the calls of a local workspace with no one signed in as the local person', async () => {
		const made = await installed();
		expect((await made.kernel.call('auth-sign-out', {})).success).toBe(true);
		const added = await made.kernel.call('hello-list', {}, { scope: 'workspace' });
		expect(added.success, JSON.stringify(added.error)).toBe(true);
		const rows = (
			await made.kernel.call<UsageV1>(
				'app-usage-get',
				{ instance: 'hello' },
				{ scope: 'workspace' }
			)
		).data?.rows;
		expect(rows).toEqual([{ command: 'hello-list', surface: 'palette', calls: 1, failures: 0 }]);
	});

	it('P7-A9: counts from since on, and reports the first call counted when none is given', async () => {
		const made = await installed();
		expect((await made.kernel.call('groceries-item-add', { name: 'Oats' })).success).toBe(true);
		const all = await usage(made);
		expect(all.rows).toHaveLength(1);
		const first = (await made.journal.read()).find(
			(entry) => entry.command === 'groceries-item-add'
		);
		expect(all.since).toBe(first?.timestamp);
		const later = new Date(Date.parse(first?.timestamp ?? '') + 1).toISOString();
		expect(await usage(made, { since: later })).toEqual({ since: later, rows: [] });
		expect(
			await made.kernel.call('app-usage-get', { instance: 'groceries', since: 'last week' })
		).toMatchObject({ success: false, error: { code: 'VALIDATION_ERROR' } });
	});

	it("P7-A9: does not count a handler's own nested calls, nor other apps' commands", async () => {
		const made = await installed();
		expect((await made.kernel.call('groceries-item-add', { name: 'Oats' })).success).toBe(true);
		expect((await made.kernel.call('app-list', {})).success).toBe(true);
		const mine = (await made.journal.read()).find(
			(entry) => entry.command === 'groceries-item-add'
		);
		if (!mine) throw new Error('no groceries-item-add entry');
		const { seq: _seq, ...record } = mine;
		await made.journal.append({
			...record,
			context: { ...record.context, parent: 'loam-parent-1' },
		} as never);
		expect((await usage(made)).rows).toEqual([
			{ command: 'groceries-item-add', surface: 'palette', calls: 1, failures: 0 },
		]);
	});

	it('P7-A9: an instance the caller cannot see is refused with APP_INSTANCE_NOT_FOUND and the way forward', async () => {
		const made = await installed();
		const refused = await made.kernel.call('app-usage-get', { instance: 'payroll' });
		expect(refused).toMatchObject({ success: false, error: { code: 'APP_INSTANCE_NOT_FOUND' } });
		expect(refused.error?.suggestion).toContain('app-list');
	});
});
