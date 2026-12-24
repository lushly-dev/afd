/** The Autonomy section's trusted apps (#5633): which apps have a switch, what it shows and what a press writes. */

import { describe, expect, it } from 'vitest';
import { type TrustRecordV1, trustInput, trustRows } from './trusted-apps.js';

const record = (id: string, extra: Partial<TrustRecordV1> = {}): TrustRecordV1 => ({
	id,
	transport: 'http',
	overrides: {},
	listed: 'one',
	...extra,
});
const titleOf = (instance: string) =>
	({ pictures: 'Pictures', post: 'Mail' })[instance] ?? instance;

describe('the trusted apps list (#5633)', () => {
	it('lists each connected app in use by title, and no app that runs inside Loam', () => {
		const inside = record('inside');
		delete inside.transport;
		expect(
			trustRows(
				[
					record('pictures', { trusted: true }),
					record('post'),
					inside,
					record('gone', { listed: null }),
					record('off', { overrides: { enabled: false } }),
				],
				titleOf
			)
		).toEqual([
			{ instance: 'post', title: 'Mail', on: false, reviewed: false },
			{ instance: 'pictures', title: 'Pictures', on: true, reviewed: true },
		]);
	});

	it('shows an owner’s word over the deployment’s, and says the deployment reviewed it', () => {
		const [off] = trustRows(
			[record('pictures', { trusted: true, overrides: { trusted: false } })],
			titleOf
		);
		expect(off).toMatchObject({ on: false, reviewed: true });
		const [on] = trustRows([record('pictures', { overrides: { trusted: true } })], titleOf);
		expect(on).toMatchObject({ on: true, reviewed: false });
	});

	it('writes only what differs from the deployment, so clearing it follows the deployment again', () => {
		const row = { instance: 'pictures', title: 'Pictures', on: false };
		expect(trustInput({ ...row, reviewed: false }, true)).toEqual({
			instance: 'pictures',
			trusted: true,
		});
		expect(trustInput({ ...row, reviewed: false }, false)).toEqual({
			instance: 'pictures',
			trusted: null,
		});
		expect(trustInput({ ...row, reviewed: true }, false)).toEqual({
			instance: 'pictures',
			trusted: false,
		});
		expect(trustInput({ ...row, reviewed: true }, true)).toEqual({
			instance: 'pictures',
			trusted: null,
		});
	});
});
