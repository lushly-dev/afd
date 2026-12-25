import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { lazyCopilot } from './copilot-lazy.js';

const LOCAL = { id: 'local', kind: 'test', model: 'test' } as never;
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

/** A loader whose first `failures` calls reject, as a chunk that did not arrive does. */
function flakyHost(failures: number) {
	const started: string[] = [];
	const listeners = new Map<string, (event: never) => void>();
	let loads = 0;
	const load = async () => {
		loads += 1;
		if (loads <= failures) throw new TypeError('Failed to fetch dynamically imported module');
		return {
			start(run: { runId: string }) {
				started.push(run.runId);
				for (const listener of listeners.values()) listener(run.runId as never);
			},
			pick: async () => 'picked',
			reset: () => listeners.clear(),
			subscribe(session: string, listener: (event: never) => void) {
				listeners.set(session, listener);
				return () => listeners.delete(session);
			},
		} as never;
	};
	return { load, started };
}

function turn(lazy: ReturnType<typeof lazyCopilot>, runId: string) {
	const settled: string[] = [];
	lazy.options.runner?.start({
		runId,
		signal: new AbortController().signal,
		settle: (outcome: { state: string }) => settled.push(outcome.state),
	} as never);
	return settled;
}

describe('a copilot chunk that did not load', () => {
	beforeEach(() => vi.stubGlobal('reportError', vi.fn()));
	afterEach(() => vi.unstubAllGlobals());

	it('control: starts a turn when the first load succeeds', async () => {
		const { load, started } = flakyHost(0);
		const lazy = lazyCopilot({ default: 'local', providers: [LOCAL] }, load);
		turn(lazy, 'rid_1');
		await tick();
		expect(started).toEqual(['rid_1']);
	});

	it('is loaded again by the next turn', async () => {
		const { load, started } = flakyHost(1);
		const lazy = lazyCopilot({ default: 'local', providers: [LOCAL] }, load);
		const first = turn(lazy, 'rid_1');
		await tick();
		expect(first).toEqual(['failed']);
		turn(lazy, 'rid_2');
		await tick();
		expect(started, 'the next turn never asked for the chunk again').toEqual(['rid_2']);
	});

	it('is loaded again by the next draft grading', async () => {
		const { load } = flakyHost(1);
		const { runner } = lazyCopilot({ default: 'local', providers: [LOCAL] }, load).options;
		await expect(runner?.pick?.({} as never)).rejects.toThrow('Failed to fetch');
		await expect(runner?.pick?.({} as never)).resolves.toBe('picked');
	});

	it('gives a panel that subscribed meanwhile the events of the turn that loads it', async () => {
		const { load } = flakyHost(1);
		const lazy = lazyCopilot({ default: 'local', providers: [LOCAL] }, load);
		const heard: unknown[] = [];
		const closed: unknown[] = [];
		lazy.panel.subscribe('ses_1', (event) => heard.push(event));
		const close = lazy.panel.subscribe('ses_2', (event) => closed.push(event));
		await tick();
		close();
		turn(lazy, 'rid_1');
		await tick();
		expect(heard).toEqual(['rid_1']);
		expect(closed, 'a closed panel was subscribed').toEqual([]);
	});

	it.each(['while it loads', 'once it failed'])(
		'forgets the previous person’s subscription when the person changes %s',
		async (when) => {
			const { load, started } = flakyHost(1);
			const lazy = lazyCopilot({ default: 'local', providers: [LOCAL] }, load);
			const previous: unknown[] = [];
			const next: unknown[] = [];
			lazy.panel.subscribe('ses_1', (event) => previous.push(event));
			if (when === 'once it failed') await tick();
			// A rejection nobody handles here fails the run.
			lazy.options.runner?.reset?.();
			lazy.panel.subscribe('ses_2', (event) => next.push(event));
			await tick();
			turn(lazy, 'rid_1');
			await tick();
			expect(started).toEqual(['rid_1']);
			expect(previous).toEqual([]);
			expect(next).toEqual(['rid_1']);
		}
	);
});
