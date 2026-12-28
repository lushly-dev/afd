// @vitest-environment happy-dom
/** What waiting for a connected app takes (D271). */

import type { LoamKernel } from '@lushly-dev/loam-kernel';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SOON_MS, waits, whileWaiting } from './late-answer.js';

const said = () => {
	const calls: Array<[string, unknown]> = [];
	const call = (async (name: string, input: unknown) => {
		calls.push([name, input]);
		return { success: true, data: { overlayId: 'one' } };
	}) as unknown as LoamKernel['call'];
	return { call, calls };
};

describe('an answer that is late', () => {
	beforeEach(() => void vi.useFakeTimers());
	afterEach(() => void vi.useRealTimers());

	it('is said to be waited for only once it has taken a while, until it comes', async () => {
		const { call, calls } = said();
		expect(await whileWaiting(call, 'Making Label', Promise.resolve(1))).toBe(1);
		await vi.advanceTimersByTimeAsync(SOON_MS * 2);
		expect(calls).toEqual([]);
		let end = (_: number) => {};
		const work = whileWaiting(call, 'Making Label', new Promise<number>((done) => (end = done)));
		await vi.advanceTimersByTimeAsync(SOON_MS);
		expect(calls).toEqual([
			['toast-show', { tone: 'info', sticky: true, message: 'Making Label' }],
		]);
		end(2);
		expect(await work).toBe(2);
		await vi.advanceTimersByTimeAsync(0);
		expect(calls.at(-1)).toEqual(['overlay-dismiss', { overlayId: 'one' }]);
	});

	it('takes the words away when it never comes', async () => {
		const { call, calls } = said();
		const work = whileWaiting(
			call,
			'Making Label',
			new Promise((_, fail) => setTimeout(() => fail(new Error('gone')), SOON_MS * 2))
		);
		const failed = expect(work).rejects.toThrow('gone');
		await vi.advanceTimersByTimeAsync(SOON_MS * 2);
		await failed;
		await vi.advanceTimersByTimeAsync(0);
		expect(calls.map(([name]) => name)).toEqual(['toast-show', 'overlay-dismiss']);
	});

	it('is for who still waits: not once they have pressed something new', () => {
		const press = (type: string, init = {}) => window.dispatchEvent(new KeyboardEvent(type, init));
		const { goesOn, end } = waits();
		press('keydown', { key: 'Enter', repeat: true });
		expect(goesOn()).toBe(true);
		press('pointerdown');
		expect(goesOn()).toBe(false);
		const next = waits();
		press('keydown', { key: 'a' });
		expect(next.goesOn()).toBe(false);
		end();
	});
});
