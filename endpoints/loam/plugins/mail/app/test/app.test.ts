/** The app's manifest: what it may call, and that `loam app check` takes it. */

import { fileURLToPath } from 'node:url';
import { appCheck, readAppManifest } from '@lushly-dev/loam-cli';
import { describe, expect, it } from 'vitest';
import { CHANGES, HELD, READS, WRITES } from './grant.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

describe('mailapp', () => {
	it('passes app check', async () => {
		const report = await appCheck({ dir: ROOT });
		expect(report.refusals).toEqual([]);
	});

	it("holds the calls and events grants, calls F7a's reads, F7c's changes and F6's reply of the mounted instance `mail`, and has no command of its own", async () => {
		const manifest = await readAppManifest(ROOT);
		expect(manifest.manifest_version).toBe(2);
		expect(manifest.plugin).toMatchObject({ id: 'mailapp', title: 'Mail', kind: 'native' });
		expect(manifest.grants?.map(({ name }) => name)).toEqual(['calls', 'events']);
		expect(manifest.calls).toEqual([
			{
				app: 'mail',
				commands: [...READS, ...CHANGES, ...WRITES, ...HELD],
			},
		]);
		// No command of its own, so no agent reads mail through it unlabelled (the kernel's P5-A4; the amendment's A3).
		expect(manifest.commands ?? []).toEqual([]);
	});
});
