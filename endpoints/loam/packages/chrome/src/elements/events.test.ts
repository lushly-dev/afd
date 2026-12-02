/** `leavesPerson`: which kernel events clear the persona the shell drew (phase 3 specification, 6.1; #3844). */

import { describe, expect, it } from 'vitest';
import { leavesPerson } from './events.js';

const settle = { command: 'session-settle', success: true, mutation: true } as const;

describe('leavesPerson (#3844)', () => {
	it('keeps the persona on a same-person membership settle, which marks `actorChanged` alone', () => {
		expect(
			leavesPerson({ ...settle, actorChanged: true } as Parameters<typeof leavesPerson>[0])
		).toBe(false);
	});

	it('clears it on a change of person, and on a sign-in or sign-out that succeeded', () => {
		expect(leavesPerson({ ...settle, personChanged: true })).toBe(true);
		expect(leavesPerson({ command: 'auth-sign-in', success: true, mutation: true })).toBe(true);
		expect(leavesPerson({ command: 'auth-sign-out', success: true, mutation: true })).toBe(true);
		expect(leavesPerson({ command: 'auth-sign-in', success: false, mutation: true })).toBe(false);
		expect(leavesPerson({ command: 'persona-set', success: true, mutation: true })).toBe(false);
	});
});
