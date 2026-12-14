/**
 * @fileoverview Regression test: disabling a mounted instance via `workspace-app-set` and
 * revoking restricted project access through `HostModule.callAs` (`project-update`) both close
 * idle active relayed `subscriptions/listen` streams immediately.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { SUBSCRIPTION_ID_META_KEY } from './message.js';
import {
	createHostSubHarness,
	expectCloseWithin,
	type HostSubHarness,
} from './subscriptions-test-support.js';

let host: HostSubHarness;

beforeAll(async () => {
	host = await createHostSubHarness('loam-sub-lifecycle-');
}, 120_000);

afterAll(async () => {
	await host?.close();
});

describe('hosted relay subscriptions: workspace-app-set and HostModule.callAs teardown', () => {
	it('closes idle streams immediately on workspace-app-set disablement and HostModule.callAs project-update revocation', async () => {
		const ownerId = host.ids['olu@acme.example'] as string;
		const beaId = host.ids['bea@acme.example'] as string;

		const disabledStream = await host.openStream(host.beaCookie1, ['notes://state/workspace'], {
			id: 'disable-1',
		});
		expect(disabledStream.status, disabledStream.errorText).toBe(200);
		await vi.waitFor(() => expect(disabledStream.events).toHaveLength(1));

		const disableRes = await host.kernelCall(host.ownerCookie, ownerId, 'workspace-app-set', {
			instance: 'notes',
			enabled: false,
		});
		expect(disableRes.success, JSON.stringify(disableRes.error)).toBe(true);

		expect(await expectCloseWithin(disabledStream, 'workspace-app-set disablement')).toEqual({
			cut: false,
		});
		expect(disabledStream.events.at(-1)).toMatchObject({
			jsonrpc: '2.0',
			id: 'disable-1',
			result: {
				resultType: 'complete',
				_meta: { [SUBSCRIPTION_ID_META_KEY]: 'disable-1' },
			},
		});

		const reenableRes = await host.kernelCall(host.ownerCookie, ownerId, 'workspace-app-set', {
			instance: 'notes',
			enabled: true,
		});
		expect(reenableRes.success, JSON.stringify(reenableRes.error)).toBe(true);

		const created = await host.kernelCall(host.ownerCookie, ownerId, 'project-create', {
			name: 'Vault',
			slug: 'vault',
			access: { mode: 'restricted', members: [ownerId, beaId] },
		});
		expect(created.success, JSON.stringify(created.error)).toBe(true);
		const vaultId = (created.data as { id: string }).id;

		const moduleStream = await host.openStream(
			host.beaCookie1,
			[`notes://state/project/${vaultId}`],
			{ id: 'mod-rev-1', project: vaultId }
		);
		expect(moduleStream.status, moduleStream.errorText).toBe(200);
		await vi.waitFor(() => expect(moduleStream.events).toHaveLength(1));

		const modRevoke = await host.hostFetch(`${host.profile.origin}${host.base}api/subprobe/call`, {
			method: 'POST',
			headers: {
				origin: host.profile.origin,
				'content-type': 'application/json',
				cookie: host.ownerCookie,
				'loam-person': ownerId,
			},
			body: JSON.stringify({
				command: 'project-update',
				input: { project: vaultId, access: { mode: 'restricted', members: [ownerId] } },
				scope: { workspace: 'acme' },
			}),
		});
		expect(modRevoke.status, await modRevoke.clone().text()).toBe(200);
		expect(((await modRevoke.json()) as { result: { success: boolean } }).result.success).toBe(
			true
		);

		expect(await expectCloseWithin(moduleStream, 'HostModule.callAs project-update')).toEqual({
			cut: false,
		});
		expect(moduleStream.events.at(-1)).toMatchObject({
			jsonrpc: '2.0',
			id: 'mod-rev-1',
			result: {
				resultType: 'complete',
				_meta: { [SUBSCRIPTION_ID_META_KEY]: 'mod-rev-1' },
			},
		});
	});
});
