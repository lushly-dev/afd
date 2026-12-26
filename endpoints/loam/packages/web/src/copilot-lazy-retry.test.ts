import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { lazyCopilot } from './copilot-lazy.js';

const LOCAL = { id: 'local', kind: 'test', model: 'test' } as never;
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

/** A loader whose first `failures` calls reject, as a chunk that did not arrive does. */
function flakyHost(failures: number) {
	const started: string[] = [];
	// Every subscription, so one made twice is heard twice.
	const listeners = new Set<{ session: string; listener: (event: never) => void }>();
	let loads = 0;
	const load = async () => {
		loads += 1;
		if (loads <= failures) throw new TypeError('Failed to fetch dynamically imported module');
		return {
			start(run: { runId: string; session: { id: string } }) {
				started.push(run.runId);
				for (const { session, listener } of listeners)
					if (session === run.session.id) listener(run.runId as never);
			},
			pick: async () => 'picked',
			reset: () => listeners.clear(),
			subscribe(session: string, listener: (event: never) => void) {
				const made = { session, listener };
				listeners.add(made);
				return () => listeners.delete(made);
			},
		} as never;
	};
	return { load, started };
}

function turn(
	lazy: ReturnType<typeof lazyCopilot>,
	runId: string,
	session = 'ses_1',
	signal = new AbortController().signal
) {
	const settled: string[] = [];
	lazy.options.runner?.start({
		session: { id: session },
		runId,
		signal,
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
			turn(lazy, 'rid_1', 'ses_2');
			await tick();
			expect(started).toEqual(['rid_1']);
			expect(previous).toEqual([]);
			expect(next).toEqual(['rid_1']);
		}
	);

	/** What the panel's client reads as a run that failed. */
	const failed = (runId: string, session: string) => ({
		runId,
		event: {
			type: 'RUN_ERROR',
			runId,
			threadId: session,
			message: 'RUN_ERROR',
		},
	});

	it('tells the panel whose turn failed, and no other, then gives it the next turn once (#5855)', async () => {
		const { load, started } = flakyHost(1);
		const lazy = lazyCopilot({ default: 'local', providers: [LOCAL] }, load);
		const heard: unknown[] = [];
		const other: unknown[] = [];
		const closed: unknown[] = [];
		lazy.panel.subscribe('ses_1', (event) => heard.push(event));
		lazy.panel.subscribe('ses_2', (event) => other.push(event));
		const close = lazy.panel.subscribe('ses_1', (event) => closed.push(event));
		const settled = turn(lazy, 'rid_1');
		close();
		await tick();
		expect(settled).toEqual(['failed']);
		expect(heard).toEqual([failed('rid_1', 'ses_1')]);
		expect(other, 'another session was told').toEqual([]);
		turn(lazy, 'rid_2');
		await tick();
		expect(started).toEqual(['rid_2']);
		expect(heard).toEqual([failed('rid_1', 'ses_1'), 'rid_2']);
		expect(other, 'another session heard the next turn').toEqual([]);
		expect(closed, 'a closed panel was told').toEqual([]);
	});

	it('tells the panel of each turn whose load failed, once', async () => {
		const { load } = flakyHost(2);
		const lazy = lazyCopilot({ default: 'local', providers: [LOCAL] }, load);
		const heard: unknown[] = [];
		lazy.panel.subscribe('ses_1', (event) => heard.push(event));
		for (const runId of ['rid_1', 'rid_2', 'rid_3']) {
			turn(lazy, runId);
			await tick();
		}
		expect(heard).toEqual([failed('rid_1', 'ses_1'), failed('rid_2', 'ses_1'), 'rid_3']);
	});

	it('leaves the kernel what an earlier part of the turn had already spent', async () => {
		const { load } = flakyHost(1);
		const lazy = lazyCopilot({ default: 'local', providers: [LOCAL] }, load);
		const settle = vi.fn();
		lazy.options.runner?.start({
			session: { id: 'ses_1' },
			runId: 'rid_1',
			signal: new AbortController().signal,
			spent: { usage: { inputTokens: 900, outputTokens: 80 }, rounds: 2 },
			settle,
		} as never);
		await tick();
		// The kernel reads a `usage` it is given in place of its own, so a zero here would erase the turn's.
		expect(settle.mock.calls).toEqual([[{ state: 'failed', failure: { code: 'RUN_ERROR' } }]]);
	});

	it('tells no one of a turn that was stopped while its load failed', async () => {
		const { load } = flakyHost(1);
		const lazy = lazyCopilot({ default: 'local', providers: [LOCAL] }, load);
		const heard: unknown[] = [];
		lazy.panel.subscribe('ses_1', (event) => heard.push(event));
		const stop = new AbortController();
		turn(lazy, 'rid_1', 'ses_1', stop.signal);
		stop.abort();
		await tick();
		expect(heard).toEqual([]);
	});

	it('tells neither person of a turn whose load fails after the person changed', async () => {
		const { load } = flakyHost(1);
		const lazy = lazyCopilot({ default: 'local', providers: [LOCAL] }, load);
		const previous: unknown[] = [];
		const next: unknown[] = [];
		lazy.panel.subscribe('ses_1', (event) => previous.push(event));
		const stop = new AbortController();
		turn(lazy, 'rid_1', 'ses_1', stop.signal);
		// The kernel stops every turn before it resets the runner.
		stop.abort();
		lazy.options.runner?.reset?.();
		lazy.panel.subscribe('ses_2', (event) => next.push(event));
		await tick();
		expect([previous, next]).toEqual([[], []]);
		turn(lazy, 'rid_2', 'ses_2');
		await tick();
		expect([previous, next]).toEqual([[], ['rid_2']]);
	});
});
