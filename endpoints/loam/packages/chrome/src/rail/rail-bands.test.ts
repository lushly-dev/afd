/** `RailBands`' announcement of a change of scope (phase 2 specification, 7.8). */

import type { ScopeChangeV2 } from '@lushly-dev/loam-kernel';
import { describe, expect, it, vi } from 'vitest';
import type { LoamShell } from '../elements/shell.js';
import { RailBands } from './rail-bands.js';

/** A shell with no parts to render into, whose reads answer `project`'s scope and a project-only app. */
function shellAt(project: { id: string; slug: string; name: string } | null) {
	const shell = {
		listsApps: true,
		appCount: 1,
		appList: [],
		announcement: '',
		workspaceName: '',
		projectName: '',
		shadowRoot: null,
		ownerDocument: { title: '', createElement: () => ({ remove() {} }) },
		kernel: {
			call: async () => ({
				success: true,
				data: {
					active: null,
					apps: [
						{
							instance: 'tracker',
							title: 'Tracker',
							order: 30,
							scopeLevels: ['project'],
							rail: true,
							state: 'ready',
							available: project !== null,
						},
					],
				},
			}),
		},
		readState: async () => ({
			scope: project ? { workspace: 'personal', project: project.id } : { workspace: 'personal' },
			workspace: { id: 'personal', name: 'Personal' },
			project,
			section: 'projects',
			path: '',
			active: null,
		}),
	};
	return shell;
}

const change = (extra: Partial<ScopeChangeV2>): ScopeChangeV2 => ({
	from: { workspace: 'personal', project: 'prj_atlas' },
	to: { workspace: 'personal' },
	reason: 'scope-set',
	...extra,
});

it("keeps main's heading to what the rail shows, and leaves one that says what could not load (D272)", async () => {
	const project = { id: 'prj_atlas', slug: 'atlas', name: 'Atlas' };
	const shell = Object.assign(shellAt(null), { landing: 'No apps yet' });
	const { data } = await shell.kernel.call();
	const has = (rail: boolean) => {
		const apps = data.apps.map((app) => ({ ...app, rail }));
		shell.kernel.call = async () => ({ success: true, data: { ...data, apps } });
	};
	const rail = new RailBands(shell as unknown as LoamShell);
	has(false);
	await rail.refresh();
	expect(shell.landing).toBe('Choose a project');
	// The icon comes once its app has connected.
	has(true);
	await rail.refresh();
	expect(shell.landing).toBe('Choose an app');
	has(false);
	shell.readState = shellAt(project).readState;
	await rail.refresh();
	expect(shell.landing).toBe('Choose a document');
	shell.landing = 'Apps could not load. Reload to try again.';
	has(true);
	await rail.refresh();
	expect(shell.landing).toBe('Apps could not load. Reload to try again.');
	expect(rail.landing).toBe('Choose an app');
});

it("repeats the panel's words for an empty project, until an app has an icon there or they no longer hold (#6307)", async () => {
	const project = { id: 'prj_atlas', slug: 'atlas', name: 'Atlas' };
	const shell = Object.assign(shellAt(project), { landing: 'No apps yet' });
	const { data } = await shell.kernel.call();
	const has = (rail: boolean) => {
		const apps = data.apps.map((app) => ({ ...app, rail }));
		shell.kernel.call = async () => ({ success: true, data: { ...data, apps } });
	};
	const rail = new RailBands(shell as unknown as LoamShell);
	has(false);
	await rail.refresh();
	expect(shell.landing).toBe('Choose a document');
	rail.sayEmpty('No documents yet.');
	expect(shell.landing).toBe('No documents yet.');
	has(true);
	await rail.refresh();
	expect(shell.landing).toBe('Choose an app');
	has(false);
	await rail.refresh();
	expect(shell.landing).toBe('No documents yet.');
	rail.sayEmpty();
	expect(shell.landing).toBe('Choose a document');
	// What could not load stays said.
	shell.landing = 'Apps could not load. Reload to try again.';
	rail.sayEmpty('No documents yet.');
	expect(shell.landing).toBe('Apps could not load. Reload to try again.');
	expect(rail.landing).toBe('No documents yet.');
	// With no project open, the words are about nothing.
	shell.readState = shellAt(null).readState;
	await rail.refresh();
	expect(rail.landing).toBe('Choose a project');
});

it('discards a late app list across disconnect and reconnect', async () => {
	const shell = shellAt(null);
	const rail = new RailBands(shell as unknown as LoamShell);
	const original = await shell.kernel.call();
	const pending = Promise.withResolvers<typeof original>();
	await rail.refresh();
	expect(shell.appList).toEqual(original.data.apps);
	shell.kernel.call = () => pending.promise;
	const stale = rail.refresh();
	rail.disconnect();
	const atDisconnect = { count: shell.appCount, apps: shell.appList };
	shell.kernel.call = async () => ({ success: true, data: { apps: [], active: null } });
	await rail.refresh();
	pending.resolve(original);
	await stale;
	expect(shell.appList).toEqual([]);
	expect(shell.appCount).toBe(0);
	expect(atDisconnect).toEqual({ count: 0, apps: [] });
});

describe('RailBands: the live region (7.8)', () => {
	it('announces the place a change lands in, and the app it left', async () => {
		const shell = shellAt(null);
		const rail = new RailBands(shell as unknown as LoamShell);
		await rail.refresh(change({ left: 'tracker' }));
		expect(shell.announcement).toBe('No project. Tracker closed');
	});

	it('keeps the first app left when a second change comes before a read renders (L3)', async () => {
		const shell = shellAt(null);
		const rail = new RailBands(shell as unknown as LoamShell);
		// Both start before either read answers: only the later renders, and it owes the first's "closed".
		const first = rail.refresh(change({ left: 'tracker' }));
		const second = rail.refresh(change({ reason: 'actor' }));
		await Promise.all([first, second]);
		expect(shell.announcement).toBe('No project. Tracker closed');
		// Announced once: the next change says only where it went.
		await rail.refresh(change({}));
		expect(shell.announcement).toBe('No project');
	});

	it('skips redundant renders for identical emphasis and deferred refresh, while keeping immediate clear on person change (#3844)', async () => {
		const shell = shellAt(null);
		const rail = new RailBands(shell as unknown as LoamShell);
		await rail.refresh();
		const renderSpy = vi.spyOn(rail, 'render');

		// Identical empty emphasis is a no-op.
		rail.emphasis = [];
		expect(renderSpy).toHaveBeenCalledTimes(0);

		// Deferred emphasis update followed by refresh renders once, not twice.
		rail.setEmphasis(['tracker'], false);
		expect(renderSpy).toHaveBeenCalledTimes(0);
		expect(rail.emphasis).toEqual(['tracker']);
		await rail.refresh();
		expect(renderSpy).toHaveBeenCalledTimes(1);

		// Identical non-empty emphasis is a no-op.
		rail.emphasis = ['tracker'];
		expect(renderSpy).toHaveBeenCalledTimes(1);

		// I2: clearing emphasis on person change renders immediately once.
		rail.emphasis = [];
		expect(renderSpy).toHaveBeenCalledTimes(2);
		expect(rail.emphasis).toEqual([]);
	});
});

describe('RailBands: what it hears', () => {
	it('reads the apps again when a version is published, installed or revoked, not on a draft write (phase 8 Trial B)', () => {
		const rail = new RailBands(shellAt(null) as unknown as LoamShell);
		const refresh = vi.spyOn(rail, 'refresh').mockResolvedValue(undefined);
		const heard = (command: string) =>
			rail.heard({ command, success: true, mutation: true } as never);
		for (const command of ['app-publish', 'app-install', 'app-uninstall', 'app-revoke-self'])
			heard(command);
		expect(refresh).toHaveBeenCalledTimes(4);
		heard('app-draft-write');
		heard('app-check');
		expect(refresh).toHaveBeenCalledTimes(4);
	});
});
