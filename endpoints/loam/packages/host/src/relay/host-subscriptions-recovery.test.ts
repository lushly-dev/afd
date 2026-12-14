/**
 * @fileoverview Regression test: password account recovery (`/loam/recover/password`) closes
 * the recovered account's prior idle relayed `subscriptions/listen` streams immediately.
 */

import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { SUBSCRIPTION_ID_META_KEY } from './message.js';
import {
	createHostSubHarness,
	expectCloseWithin,
	type HostSubHarness,
} from './subscriptions-test-support.js';

let host: HostSubHarness;

beforeAll(async () => {
	host = await createHostSubHarness('loam-sub-recovery-');
}, 120_000);

afterAll(async () => {
	await host?.close();
});

describe('hosted relay subscriptions: account recovery teardown', () => {
	it('closes prior idle streams immediately on /loam/recover/password', async () => {
		const idle = await host.openStream(host.beaCookie1, ['notes://state/workspace'], {
			id: 'rec-1',
		});
		expect(idle.status, idle.errorText).toBe(200);
		await vi.waitFor(() => expect(idle.events).toHaveLength(1));

		const reqRes = await host.hostFetch(
			`${host.profile.origin}${host.base}api/auth/loam/recover/request`,
			{
				method: 'POST',
				headers: { origin: host.profile.origin, 'content-type': 'application/json' },
				body: JSON.stringify({ email: 'bea@acme.example' }),
			}
		);
		expect(reqRes.status).toBe(200);

		let token: string | undefined;
		await vi.waitFor(() => {
			const lines = readFileSync(host.profile.mail, 'utf8')
				.trim()
				.split('\n')
				.filter(Boolean)
				.map((line) => JSON.parse(line) as { to?: string; text?: string });
			const message = lines.findLast(
				(m) => m.to === 'bea@acme.example' && m.text?.includes('token=')
			);
			const match = message?.text?.match(/https?:\/\/\S+token=([^\s&]+)/);
			const rawToken = match?.[1];
			expect(rawToken).toBeTruthy();
			token = decodeURIComponent(rawToken ?? '');
		});

		const recoverRes = await host.hostFetch(
			`${host.profile.origin}${host.base}api/auth/loam/recover/password`,
			{
				method: 'POST',
				headers: { origin: host.profile.origin, 'content-type': 'application/json' },
				body: JSON.stringify({ token, password: 'a brand new recovery passphrase' }),
			}
		);
		expect(recoverRes.status, await recoverRes.clone().text()).toBe(200);

		expect(await expectCloseWithin(idle, 'password recovery')).toEqual({ cut: false });
		expect(idle.events.at(-1)).toMatchObject({
			jsonrpc: '2.0',
			id: 'rec-1',
			result: {
				resultType: 'complete',
				_meta: { [SUBSCRIPTION_ID_META_KEY]: 'rec-1' },
			},
		});
	});
});
