import { describe, expect, it } from 'vitest';
import { remainingMs } from './browser/quiet.js';

interface Case {
	end?: number;
	playState?: AnimationPlayState;
	playbackRate?: number;
	currentTime?: CSSNumberish;
}

const cases: [name: string, animation: Case, left: number][] = [
	['a running one', {}, 300],
	['one in its delay', { currentTime: -200 }, 600],
	['one at double speed', { playbackRate: 2 }, 150],
	['one running backwards', { playbackRate: -1 }, 100],
	['one past its end at no speed', { playbackRate: 0, currentTime: 500 }, Infinity],
	['a paused one', { playState: 'paused' }, Infinity],
	['a finished one', { playState: 'finished', currentTime: 400 }, Infinity],
	['a spinner', { end: Infinity }, Infinity],
	['one driven by scrolling', { currentTime: {} as CSSNumericValue }, Infinity],
];

describe('remainingMs', () => {
	it.each(cases)('is what %s has left', (_name, { end = 400, ...animation }, left) => {
		const effect = { getComputedTiming: () => ({ endTime: end }) };
		const running = { playState: 'running', playbackRate: 1, currentTime: 100 } as const;
		expect(remainingMs({ ...running, ...animation, effect })).toBe(left);
	});
});
