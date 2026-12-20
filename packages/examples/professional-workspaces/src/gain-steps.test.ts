import { expect, it } from 'vitest';
import { createSession } from './session.js';

const agent = { actor: { kind: 'agent' as const } };

it('accepts only exact half-decibel steps even when the gain is very close to zero', async () => {
	const session = createSession('gain', () => {});
	const [list, set] = session.commands;
	const rev = (await list.handler({ limit: 1, offset: 0 }, agent)).data?.controls[0]?.rev;
	if (!rev) throw new Error('Expected gain to be registered.');
	for (const value of [1e-15, -1e-15]) {
		const result = await set.handler({ values: [{ id: 'gain', value, rev }] }, agent);
		expect(result.success).toBe(false);
	}
	expect(session.counts.requests).toBe(0);
	expect(session.undoCount).toBe(0);
	const zero = await set.handler({ values: [{ id: 'gain', value: 0, rev }] }, agent);
	expect(zero.success).toBe(true);
	expect(session.value).toBe(0);
});
