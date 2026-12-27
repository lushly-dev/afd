/** The one place a call waits for a part that loads when first needed: what it answers, however the wait ends. */
import type { CommandContext } from '@lushly-dev/afd-core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CALL_MARK } from '../scope/runtime.js';
import { onDemand, PART_WAIT_MS } from './on-demand.js';

/** A page whose person, project and life a test changes, and a part whose loads it ends one by one. */
function page() {
	const now = { people: 0, active: { workspace: 'personal' } as object, disposed: false };
	const loads: Array<{ come(part: string): void; fail(): void }> = [];
	const part = onDemand(
		{
			overlays: { people: () => now.people },
			scope: { active: () => now.active },
			disposed: () => now.disposed,
		} as unknown as Parameters<typeof onDemand>[0],
		() =>
			new Promise<string>((resolve, reject) => {
				loads.push({ come: resolve, fail: () => reject(new Error('gone')) });
			})
	);
	const context = (mark = 'active') => ({ [CALL_MARK]: mark }) as unknown as CommandContext;
	return { now, loads, part, context };
}

describe('a part loaded when first needed', () => {
	afterEach(() => vi.useRealTimers());

	it('is loaded once for every call that waits, and kept', async () => {
		const { part, loads, context } = page();
		expect([part.made, part.loading]).toEqual([undefined, false]);
		const waiting = [part.wait(context(), false), part.wait(context(), false)];
		part.begin();
		expect(part.loading).toBe(true);
		loads[0]?.come('first');
		expect(await Promise.all(waiting)).toEqual([undefined, undefined]);
		expect([part.made, part.loading, loads.length]).toEqual(['first', false, 1]);
	});

	it('is asked for again after a load that failed, and no other call that waited undoes that', async () => {
		const { part, loads, context } = page();
		const first = part.wait(context(), false).then(() => part.begin());
		const second = part.wait(context(), false);
		loads[0]?.fail();
		await Promise.all([first, second]);
		expect(part.made).toBeUndefined();
		expect(part.loading).toBe(true);
		const third = part.wait(context(), false);
		expect(loads).toHaveLength(2);
		loads[1]?.come('second');
		await third;
		expect(part.made).toBe('second');
	});

	it('is waited for no longer than its limit; the first to come is kept, however late', async () => {
		vi.useFakeTimers();
		const { part, loads, context } = page();
		const ended = vi.fn();
		void part.wait(context(), false).then(ended);
		await vi.advanceTimersByTimeAsync(PART_WAIT_MS - 1);
		expect(ended).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		expect(ended).toHaveBeenCalledWith(undefined);
		expect([part.made, part.loading]).toEqual([undefined, false]);
		// Asked for again, which hangs: the first, come late, lets go of everybody who waits, in order.
		const order: string[] = [];
		void part.wait(context(), false).then(() => order.push('one'));
		void part.wait(context(), false).then(() => order.push('two'));
		loads[0]?.come('late');
		await vi.advanceTimersByTimeAsync(0);
		expect(order).toEqual(['one', 'two']);
		expect([part.made, part.loading]).toEqual(['late', false]);
		expect(vi.getTimerCount()).toBe(0);
		loads[1]?.come('later');
		await vi.advanceTimersByTimeAsync(0);
		part.begin();
		expect([part.made, part.loading, loads.length]).toEqual(['late', false, 2]);
	});

	it('is still waited for by a later load when an earlier one fails late', async () => {
		vi.useFakeTimers();
		const { part, loads, context } = page();
		void part.wait(context(), false);
		await vi.advanceTimersByTimeAsync(PART_WAIT_MS);
		const ended = vi.fn();
		void part.wait(context(), false).then(ended);
		loads[0]?.fail();
		await vi.advanceTimersByTimeAsync(0);
		expect(ended).not.toHaveBeenCalled();
		expect(part.loading).toBe(true);
		loads[1]?.come('second');
		await vi.advanceTimersByTimeAsync(0);
		expect(ended).toHaveBeenCalledWith(undefined);
		expect(part.made).toBe('second');
	});

	it('is used when it comes before a late timer, as in a hidden tab, however long it took', async () => {
		vi.useFakeTimers();
		const { part, loads, now, context } = page();
		const waiting = [part.wait(context(), false), part.wait(context(), true)];
		vi.setSystemTime(Date.now() + PART_WAIT_MS * 6);
		now.active = { workspace: 'personal', project: 'prj_a' };
		loads[0]?.come('part');
		const [ran, opened] = await Promise.all(waiting);
		expect(ran).toBeUndefined();
		expect(part.made).toBe('part');
		// Each check is made then, so what no longer fits is refused all the same.
		expect(opened?.error).toMatchObject({ code: 'SCOPE_MISMATCH' });
	});

	it.each([
		['the workspace closed', { disposed: true }, 'KERNEL_DISPOSED'],
		['somebody else signed in', { people: 1 }, 'SESSION_CHANGED'],
	])(
		'refuses a call that waited while %s, answered from its record in a replay',
		async (_, change, code) => {
			const { part, loads, now, context } = page();
			const call = context();
			const waiting = part.wait(call, false);
			Object.assign(now, change);
			loads[0]?.come('part');
			expect((await waiting)?.error).toMatchObject({ code, suggestion: expect.any(String) });
			expect(call).toHaveProperty('replay', 'recorded');
		}
	);

	it('refuses a call stopped while it waited, and no other', async () => {
		const { part, loads, context } = page();
		const stop = new AbortController();
		const call = Object.assign(context(), { signal: stop.signal });
		const waiting = [part.wait(call, false), part.wait(context(), false)];
		stop.abort();
		loads[0]?.come('part');
		const [stopped, other] = await Promise.all(waiting);
		expect(stopped?.error).toMatchObject({ code: 'CALL_ABORTED', suggestion: expect.any(String) });
		expect(call).toHaveProperty('replay', 'recorded');
		expect(other).toBeUndefined();
	});

	it('refuses what opens where the person was, once they went to another project, and nothing else', async () => {
		const { part, loads, now, context } = page();
		const opens = part.wait(context(), true);
		const runs = part.wait(context(), false);
		// One made for a project by name goes on there, wherever the person is.
		const named = part.wait(context('run'), true);
		now.active = { workspace: 'personal', project: 'prj_a' };
		loads[0]?.come('part');
		expect((await opens)?.error).toMatchObject({ code: 'SCOPE_MISMATCH' });
		expect(await Promise.all([runs, named])).toEqual([undefined, undefined]);
	});

	it('opens where the person chose the project they were already in', async () => {
		const { part, loads, now, context } = page();
		now.active = { workspace: 'personal', project: 'prj_a' };
		const opens = part.wait(context(), true);
		// `scope-set` puts a new object there, the same or not.
		now.active = { workspace: 'personal', project: 'prj_a' };
		loads[0]?.come('part');
		expect(await opens).toBeUndefined();
	});
});
