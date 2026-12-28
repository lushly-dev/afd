/** When a page asks the connected apps what they hold (D263), decided by `connected-watch.ts` alone, on a fake clock. */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ScopeRuntime } from '../scope/runtime.js';
import type { KernelEvent } from '../types.js';
import { withConnectedApps } from './connected.js';
import {
	connectedWatch,
	pageWatch,
	QUIET_MS,
	SETTLE_MAX_MS,
	SETTLE_MS,
	SWEEP_PROJECTS,
} from './connected-watch.js';

const page = vi.hoisted(() => ({ loads: 0, heard: [] as string[] }));
vi.mock('./connected-parts.js', () => {
	page.loads++;
	return {
		pageWatch: () => ({ heard: ({ command }: { command: string }) => page.heard.push(command) }),
	};
});

const TYPES = { ui: { documents: [{ id: 'shelf', list: { command: 'x', items: 'y' } }] } };

function made({ projects = ['atlas'], active }: { projects?: string[]; active?: string } = {}) {
	const state = {
		active,
		person: 'ada' as string | undefined,
		ready: true,
		disposed: false,
		closed: new Set<string>(),
		archived: new Set<string>(),
		/** Holds the run that is under way. */
		gate: undefined as Promise<void> | undefined,
		skipped: undefined as string[] | undefined,
		/** The run under way finds no app, though it may have connected again since. */
		lost: false,
		/** The run under way was refused for this, though its app is there. */
		refused: undefined as string | undefined,
	};
	const asked: string[] = [];
	const rows = () =>
		projects.map((id, index) => ({
			id,
			status: state.archived.has(id) ? 'archived' : 'active',
			// The first is the one changed last.
			updatedAt: 1000 - index,
		}));
	const heard = connectedWatch({
		apps: () =>
			({
				mountedInstances: () => ['shelf'],
				mountedManifest: () => TYPES,
				summaries: () => [
					{ instance: 'shelf', state: state.ready ? 'ready' : 'failed', scopeLevels: ['project'] },
				],
			}) as never,
		scope: {
			active: () => ({ workspace: 'w', ...(state.active ? { project: state.active } : {}) }),
			opensIn: () => true,
			projects: { all: rows, get: (id: string) => rows().find((row) => row.id === id) },
		} as unknown as ScopeRuntime,
		clock: { now: () => Date.now() },
		disposed: () => state.disposed,
		person: () => state.person,
		allows: (project) => !state.closed.has(project),
		run: async (_iface, name, input) => {
			expect(name).toBe('document-sync');
			asked.push((input as { project: string }).project);
			await state.gate;
			const { lost } = state;
			state.lost = false;
			if (lost || !state.ready)
				return { success: false, error: { code: 'MOUNT_UNREACHABLE', message: 'x' } } as never;
			const { skipped, refused } = state;
			state.refused = undefined;
			state.skipped = undefined;
			return {
				success: true,
				data: {
					project: '',
					types: [
						{ ...(skipped ? { skipped } : {}), ...(refused ? { error: { code: refused } } : {}) },
					],
				},
			} as never;
		},
	});
	const event = (command: string, more: object = {}) =>
		heard.heard({ command, success: true, mutation: true, ...more } as KernelEvent);
	return {
		state,
		asked,
		event,
		stop: heard.stop,
		connects: () => event('app-instance-refresh', { instance: 'shelf' }),
		/** A call of the app's that changed something in `project`. */
		changed: (project: string) =>
			event('shelf-make', { instance: 'shelf', scope: { workspace: 'w', project } }),
		/** Lets what is under way end. */
		rest: () => vi.advanceTimersByTimeAsync(0),
	};
}

const listeners = new Set<() => void>();
beforeEach(() => {
	vi.useFakeTimers();
	vi.stubGlobal('addEventListener', (_: 'focus', listener: () => void) => listeners.add(listener));
	vi.stubGlobal('removeEventListener', (_: 'focus', listener: () => void) =>
		listeners.delete(listener)
	);
});
afterEach(() => {
	listeners.clear();
	vi.useRealTimers();
	vi.unstubAllGlobals();
});
const focus = () => {
	for (const listener of [...listeners]) listener();
};

describe('D263: which projects a page asks about', () => {
	it('takes the first twenty of those it may ask about, whatever else changed later', async () => {
		const projects = Array.from({ length: 50 }, (_, index) => `p${index}`);
		const { state, asked, connects, rest } = made({ projects });
		for (const id of projects.slice(0, 20)) state.closed.add(id);
		for (const id of projects.slice(20, 25)) state.archived.add(id);
		connects();
		await rest();
		expect(asked).toEqual(projects.slice(25, 25 + SWEEP_PROJECTS));
	});

	it('looks again before it asks about one that waited its turn', async () => {
		const { state, asked, connects, rest } = made({ projects: ['a', 'b', 'c', 'd'] });
		let release = () => {};
		state.gate = new Promise((resolve) => {
			release = resolve;
		});
		connects();
		await rest();
		state.closed.add('b');
		state.archived.add('c');
		release();
		await rest();
		expect(asked).toEqual(['a', 'd']);
	});

	it("forgets one person's projects when another signs in, and asks about theirs", async () => {
		const { state, asked, event, connects, changed, rest } = made({
			projects: ['a', 'b', 'c'],
			active: 'a',
		});
		let release = () => {};
		state.gate = new Promise((resolve) => {
			release = resolve;
		});
		connects();
		changed('b');
		changed('c');
		await rest();
		expect(asked).toEqual(['a']);
		state.person = 'ben';
		state.active = undefined;
		state.closed.add('b');
		state.closed.add('a');
		event('session-settle', { personChanged: true, actorChanged: true });
		release();
		await vi.advanceTimersByTimeAsync(SETTLE_MAX_MS);
		expect(asked).toEqual(['a', 'c']);
	});

	it('asks for the next person about nothing that waited for the one before them', async () => {
		const projects = Array.from({ length: SWEEP_PROJECTS + 1 }, (_, index) => `p${index}`);
		const { state, asked, event, connects, changed, rest } = made({ projects });
		connects();
		await rest();
		asked.length = 0;
		// Beyond the twenty that the next person's page asks about.
		changed(projects[SWEEP_PROJECTS] as string);
		state.person = 'ben';
		event('session-settle', { personChanged: true, actorChanged: true });
		await vi.advanceTimersByTimeAsync(SETTLE_MAX_MS);
		expect(asked).toEqual(projects.slice(0, SWEEP_PROJECTS));
	});

	it('knows a change of person from a sign-out that says nothing more, once', async () => {
		const { state, asked, event, connects, rest } = made({ active: 'atlas' });
		connects();
		await rest();
		// The same person's own sign-in is no change.
		event('auth-sign-in');
		await rest();
		expect(asked).toEqual(['atlas']);
		state.person = undefined;
		event('auth-sign-out');
		event('auth-status');
		await rest();
		expect(asked).toEqual(['atlas', 'atlas']);
	});
});

/** Holds what is under way in `state` until the returned call. */
function holdRun(state: ReturnType<typeof made>['state']): () => void {
	let release = () => {};
	state.gate = new Promise((resolve) => {
		release = () => {
			state.gate = undefined;
			resolve();
		};
	});
	return () => release();
}

describe('D263: what an app that drops was not asked', () => {
	it('is asked once it connects again: the one under way and those after it, once each', async () => {
		const { state, asked, connects, rest } = made({ projects: ['a', 'b', 'c', 'd'], active: 'a' });
		connects();
		// It has answered for the first, and drops while it is asked about the second.
		const release = holdRun(state);
		await rest();
		expect(asked).toEqual(['a', 'b']);
		state.ready = false;
		release();
		await rest();
		expect(asked).toEqual(['a', 'b']);
		state.ready = true;
		asked.length = 0;
		connects();
		await rest();
		expect(asked).toEqual(['a', 'c', 'd', 'b']);
		// Only the project in front is asked about each time an app connects.
		connects();
		await rest();
		expect(asked).toEqual(['a', 'c', 'd', 'b', 'a']);
	});

	it('is asked where it connected again before the ask under way had failed', async () => {
		const { state, asked, connects, rest } = made({ projects: ['a', 'b', 'c'], active: 'a' });
		connects();
		const release = holdRun(state);
		await rest();
		expect(asked).toEqual(['a', 'b']);
		connects();
		state.lost = true;
		release();
		await vi.advanceTimersByTimeAsync(SETTLE_MAX_MS);
		expect(asked.filter((project) => project === 'b')).toHaveLength(2);
		// One that stays away is not asked again and again.
		state.lost = true;
		connects();
		await rest();
		const { length } = asked;
		await vi.advanceTimersByTimeAsync(10 * SETTLE_MAX_MS);
		expect(asked).toHaveLength(length);
	});

	it('is asked once more, and not twice, where it connected again during an ask about the project in front', async () => {
		const { state, asked, connects, rest } = made({ projects: ['a'], active: 'a' });
		const release = holdRun(state);
		connects();
		await rest();
		expect(asked).toEqual(['a']);
		connects();
		state.lost = true;
		release();
		await vi.advanceTimersByTimeAsync(10 * SETTLE_MAX_MS);
		expect(asked).toEqual(['a', 'a']);
	});

	it('is asked no more once a fresh ask was answered, though one was to follow the ask that failed', async () => {
		const { state, asked, connects, rest } = made({ projects: ['a', 'b'], active: 'a' });
		connects();
		const release = holdRun(state);
		await rest();
		expect(asked).toEqual(['a', 'b']);
		// It connects again while it is asked about `b`, so that is asked again soon. Once more, and it is asked at once.
		state.active = undefined;
		connects();
		state.lost = true;
		release();
		await rest();
		expect(vi.getTimerCount()).toBe(1);
		connects();
		await rest();
		expect(asked).toEqual(['a', 'b', 'b']);
		await vi.advanceTimersByTimeAsync(10 * SETTLE_MAX_MS);
		expect(asked).toEqual(['a', 'b', 'b']);
	});

	it('is asked again where it connected again before its answer was used, which then was not', async () => {
		const { state, asked, connects, rest } = made({ projects: ['a', 'b'], active: 'a' });
		await rest();
		const release = holdRun(state);
		connects();
		await rest();
		release();
		await rest();
		asked.length = 0;
		// It is asked about the second, whose answer comes from before it connected again.
		const again = holdRun(state);
		state.active = 'b';
		await vi.advanceTimersByTimeAsync(QUIET_MS);
		focus();
		await rest();
		expect(asked).toEqual(['b']);
		state.active = undefined;
		connects();
		state.refused = 'DOCUMENT_TYPE_UNAVAILABLE';
		again();
		await vi.advanceTimersByTimeAsync(SETTLE_MAX_MS);
		expect(asked).toEqual(['b', 'b']);
		// One refused for a reason of its own is asked once it connects again, and not before.
		state.active = 'b';
		await vi.advanceTimersByTimeAsync(QUIET_MS);
		state.refused = 'DOCUMENT_LIST_INVALID';
		focus();
		await vi.advanceTimersByTimeAsync(10 * SETTLE_MAX_MS);
		expect(asked).toEqual(['b', 'b', 'b']);
		state.active = undefined;
		connects();
		await rest();
		expect(asked).toEqual(['b', 'b', 'b', 'b']);
	});

	it('is every project where it could not be reached when another person signed in', async () => {
		const { state, asked, event, connects, rest } = made({
			projects: ['a', 'b', 'c'],
			active: 'a',
		});
		connects();
		await rest();
		asked.length = 0;
		state.ready = false;
		state.person = 'ben';
		event('session-settle', { personChanged: true, actorChanged: true });
		await rest();
		expect(asked).toEqual([]);
		// They have gone on to another by the time it connects.
		state.active = 'b';
		state.ready = true;
		connects();
		await rest();
		expect([...asked].sort()).toEqual(['a', 'b', 'c']);
	});

	it('is a project one of its calls changed just before', async () => {
		const { state, asked, connects, changed, rest } = made({ projects: ['a', 'b'], active: 'a' });
		connects();
		await rest();
		asked.length = 0;
		changed('b');
		state.ready = false;
		await vi.advanceTimersByTimeAsync(SETTLE_MAX_MS);
		expect(asked).toEqual([]);
		state.ready = true;
		connects();
		await rest();
		expect(asked).toEqual(['a', 'b']);
	});
});

describe('D263: an ask still under way', () => {
	it.each([
		['who may not open the project in front then', 'a', 'b'],
		['who may not open the one under way', 'b', 'a'],
	])('leaves nothing to do for a person who has left, for one %s', async (_who, closed, open) => {
		const { state, asked, event, connects, rest } = made({ projects: ['a', 'b'], active: 'a' });
		connects();
		const release = holdRun(state);
		await rest();
		expect(asked).toEqual(['a', 'b']);
		// What came of `b` is nothing to the next person.
		state.skipped = ['doc_1'];
		state.person = 'ben';
		state.active = undefined;
		state.closed.add(closed);
		event('session-settle', { personChanged: true, actorChanged: true });
		release();
		await rest();
		expect(vi.getTimerCount()).toBe(0);
		await vi.advanceTimersByTimeAsync(SETTLE_MAX_MS);
		// Once more, for the one who came.
		expect(asked).toEqual(['a', 'b', open]);
	});

	it('starts no timer once the page has gone', async () => {
		const { state, asked, connects, rest, stop } = made({ projects: ['a', 'b'], active: 'a' });
		const release = holdRun(state);
		connects();
		await rest();
		state.skipped = ['doc_1'];
		stop();
		release();
		await rest();
		expect([listeners.size, vi.getTimerCount()]).toEqual([0, 0]);
		expect(asked).toEqual(['a']);
	});
});

describe('D263: where nothing asks', () => {
	it('is a page whose connected apps list no documents, which loads none of this', async () => {
		const { heard } = withConnectedApps(
			{ bus: {} } as { bus: never },
			{
				apps: () => ({
					mountedManifest: (instance: string) => (instance === 'shelf' ? TYPES : {}),
				}),
			} as never
		);
		const tell = (command: string, more: object = {}) =>
			heard?.({ command, success: true, mutation: true, ...more } as KernelEvent);
		tell('scope-set');
		tell('app-instance-refresh', { instance: 'plain' });
		tell('app-instance-refresh', { instance: 'shelf', success: false });
		tell('shelf-make', { instance: 'shelf' });
		await vi.dynamicImportSettled();
		expect(page).toEqual({ loads: 0, heard: [] });
		tell('app-instance-refresh', { instance: 'shelf' });
		await vi.dynamicImportSettled();
		tell('scope-set');
		await vi.dynamicImportSettled();
		expect(page).toEqual({ loads: 1, heard: ['app-instance-refresh', 'scope-set'] });
	});

	it('is a server, which has no person at a page, and a replay, which has the record', () => {
		for (const how of [{ gated: true }, { internals: { replaying: true } }]) {
			// It reads nothing of the page, so what it was given has nothing to read.
			const none = pageWatch(how as never);
			none.heard({
				command: 'app-instance-refresh',
				instance: 'shelf',
				success: true,
			} as KernelEvent);
			none.stop();
		}
		expect(listeners.size).toBe(0);
	});
});

describe('D263: when a page asks', () => {
	it('asks again when the person comes back to the window, at most every half minute', async () => {
		const { asked, connects, rest } = made({ active: 'atlas' });
		connects();
		await rest();
		focus();
		await rest();
		expect(asked).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(QUIET_MS);
		focus();
		await rest();
		expect(asked).toHaveLength(2);
	});

	it('waits for calls that come together, but not for ever', async () => {
		const { asked, connects, changed, rest } = made({ active: 'atlas' });
		connects();
		await rest();
		for (let call = 0; call < 12; call++) {
			changed('atlas');
			await vi.advanceTimersByTimeAsync(SETTLE_MS / 2);
		}
		// Twelve calls over 2.4 seconds, none of them SETTLE_MS from the next.
		expect(asked).toHaveLength(2);
		await vi.advanceTimersByTimeAsync(SETTLE_MAX_MS);
		expect(asked).toHaveLength(3);
		await vi.advanceTimersByTimeAsync(10 * SETTLE_MAX_MS);
		expect(asked).toHaveLength(3);
	});

	it("asks about a finished task's own project, wherever the person is", async () => {
		const { asked, connects, event, rest } = made({ projects: ['a', 'b'], active: 'a' });
		connects();
		await rest();
		asked.length = 0;
		event('task-settle', { instance: 'shelf', scope: { workspace: 'w', project: 'b' } });
		await vi.advanceTimersByTimeAsync(SETTLE_MS);
		expect(asked).toEqual(['b']);
		// One that says nothing of an app changed nothing there.
		event('task-settle', { scope: { workspace: 'w', project: 'a' } });
		await vi.advanceTimersByTimeAsync(SETTLE_MAX_MS);
		expect(asked).toEqual(['b']);
	});

	it('asks once more where another window had written newer ones', async () => {
		const { state, asked, connects, rest } = made({ active: 'atlas' });
		state.skipped = ['doc_1'];
		connects();
		await rest();
		await vi.advanceTimersByTimeAsync(SETTLE_MAX_MS);
		expect(asked).toEqual(['atlas', 'atlas']);
	});

	it('stops with the view state, which the kernel destroys as it goes', async () => {
		const destroyed: string[] = [];
		const viewState = { destroy: () => void destroyed.push('view state') };
		const watch = pageWatch({
			apps: () => ({ mountedInstances: () => ['shelf'], mountedManifest: () => TYPES }),
			auth: { getSession: () => ({ status: 'unauthenticated' }) },
			scope: { active: () => ({ workspace: 'w' }), workspace: { id: 'w' } },
			viewState,
			run: () => Promise.reject(new Error('Nothing is asked here')),
		} as never);
		watch.heard({
			command: 'shelf-make',
			success: true,
			mutation: true,
			instance: 'shelf',
			scope: { workspace: 'w', project: 'atlas' },
		} as never);
		expect([listeners.size, vi.getTimerCount()]).toEqual([1, 1]);
		await viewState.destroy();
		expect([listeners.size, vi.getTimerCount(), destroyed]).toEqual([0, 0, ['view state']]);
	});

	it.each(['at once', 'at what it hears next'])(
		'leaves no listener and no timer once the kernel has gone, %s',
		async (when) => {
			const { state, asked, connects, changed, rest, stop } = made({ active: 'atlas' });
			connects();
			await rest();
			changed('atlas');
			expect([listeners.size, vi.getTimerCount()]).toEqual([1, 1]);
			state.disposed = true;
			if (when === 'at once') stop();
			else focus();
			expect([listeners.size, vi.getTimerCount()]).toEqual([0, 0]);
			await vi.advanceTimersByTimeAsync(SETTLE_MAX_MS);
			expect(asked).toEqual(['atlas']);
		}
	);
});
