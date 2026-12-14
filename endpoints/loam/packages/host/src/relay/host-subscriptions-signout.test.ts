/**
 * @fileoverview Regression test: unauthenticated `/api/auth/sign-out` skips stream revalidation,
 * and authenticated sign-out revokes only the signed-out session without global revalidation.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { hostedMcpOf } from '../testing-only.js';
import {
	createHostSubHarness,
	expectCloseWithin,
	type HostSubHarness,
} from './subscriptions-test-support.js';

let host: HostSubHarness;

beforeAll(async () => {
	host = await createHostSubHarness('loam-sub-signout-');
}, 120_000);

afterAll(async () => {
	await host?.close();
});

describe('hosted relay subscriptions: targeted sign-out revocation', () => {
	it('skips revalidation on unauthenticated sign-out and revokes only the signed-out session', async () => {
		const mcp = hostedMcpOf(host.profile.host);
		if (!mcp) throw new Error('expected hosted MCP on dev host');
		const revalidateSpy = vi.spyOn(mcp.mountRelay, 'revalidateStreams');

		const bea1 = await host.openStream(host.beaCookie1, ['notes://state/workspace'], {
			id: 'so-bea-1',
		});
		const bea2 = await host.openStream(host.beaCookie2, ['notes://state/workspace'], {
			id: 'so-bea-2',
		});
		const olu = await host.openStream(host.ownerCookie, ['notes://state/workspace'], {
			id: 'so-olu-1',
		});
		await vi.waitFor(() => expect(bea1.events).toHaveLength(1));
		await vi.waitFor(() => expect(bea2.events).toHaveLength(1));
		await vi.waitFor(() => expect(olu.events).toHaveLength(1));

		try {
			const anonSignOut = await host.hostFetch(
				`${host.profile.origin}${host.base}api/auth/sign-out`,
				{
					method: 'POST',
					headers: { origin: host.profile.origin, 'content-type': 'application/json' },
					body: '{}',
				}
			);
			expect(anonSignOut.status).toBe(200);
			expect(revalidateSpy).not.toHaveBeenCalled();
			expect(mcp.mountRelay.activeSubscriptions).toBe(3);

			const beaSignOut = await host.hostFetch(
				`${host.profile.origin}${host.base}api/auth/sign-out`,
				{
					method: 'POST',
					headers: {
						origin: host.profile.origin,
						'content-type': 'application/json',
						cookie: host.beaCookie1,
					},
					body: '{}',
				}
			);
			expect(beaSignOut.status).toBe(200);
			expect(await expectCloseWithin(bea1, 'authenticated sign-out')).toEqual({ cut: false });
			expect(bea1.events.at(-1)).toMatchObject({
				jsonrpc: '2.0',
				id: 'so-bea-1',
				result: { resultType: 'complete' },
			});
			expect(revalidateSpy).not.toHaveBeenCalled();
			expect(mcp.mountRelay.activeSubscriptions).toBe(2);
		} finally {
			revalidateSpy.mockRestore();
			bea2.abort();
			olu.abort();
			await Promise.all([bea2.done, olu.done]);
		}
	});
});
