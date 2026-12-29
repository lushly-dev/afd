// @vitest-environment happy-dom
/** The commands an autonomy rule may name (#6402): none that only a person may run, for no agent's mode applies there. */

import type { LoamKernel } from '@lushly-dev/loam-kernel';
import { expect, it, vi } from 'vitest';
import { defineAutonomySection, type LoamAutonomySection } from './autonomy.js';

const ANSWERS: Record<string, unknown> = {
	'autonomy-list': {
		rows: [],
		ceiling: null,
		cap: null,
		cursor: null,
		writable: { workspace: { writable: true }, cap: { writable: true } },
	},
	'app-command-list': {
		commands: [
			{ name: 'pictures-picture-crop', title: 'Crop' },
			{ name: 'pictures-picture-approve', title: 'Approve', peopleOnly: true },
		],
	},
};

it('offers a rule for every command but one that only a person may run', async () => {
	defineAutonomySection();
	const section = document.createElement('loam-autonomy-section') as LoamAutonomySection;
	section.kernel = {
		call: async (name: string) =>
			name in ANSWERS ? { success: true, data: ANSWERS[name] } : { success: false },
	} as unknown as LoamKernel;
	section.scope = { workspace: 'personal' };
	section.apps = [{ instance: 'pictures', title: 'Pictures' }];
	document.body.append(section);
	await section.read();
	const offered = () =>
		[...(section.shadowRoot?.querySelectorAll('select[id$="-command"] option') ?? [])].map(
			({ textContent }) => textContent
		);
	await vi.waitFor(() => expect(offered()).toContain('Crop'));
	expect(offered()).toEqual(['Every command', 'Crop']);
});
