import { describe, expect, it } from 'vitest';
import { createSession } from './session.js';

const agent = { actor: { kind: 'agent' as const } };

describe.each(['opacity', 'gain'] as const)('%s', (id) => {
	const target = id === 'opacity' ? 62 : -3.5;

	it('exposes one property, makes one edit per fill and restores the original', async () => {
		const session = createSession(id, () => {});
		const [list, set, restore] = session.commands;
		const before = session.value;
		const result = await list.handler({ limit: 10, offset: 0 }, agent);
		expect(result.data?.controls).toMatchObject([{ id, value: before }]);
		const rev = result.data?.controls[0]?.rev;
		if (!rev) throw new Error('Expected a writable control.');
		const same = await set.handler({ values: [{ id, value: before, rev }] }, agent);
		expect(same.data?.unchanged).toEqual([id]);
		expect(session.counts.requests).toBe(0);
		const change = await set.handler({ values: [{ id, value: target, rev }] }, agent);
		expect(change.success).toBe(true);
		expect(session.value).toBe(target);
		expect(session.counts).toMatchObject({ requests: 1, accepted: 1 });
		expect(session.undoCount).toBe(1);
		const after = change.data?.changed[0];
		if (!after) throw new Error('Missing changed control.');
		const restored = await restore.handler({ controls: [{ id, rev: after.rev }] }, agent);
		expect(restored.data?.restored).toMatchObject([{ id, value: before }]);
		expect(session.value).toBe(before);
		expect(session.counts).toMatchObject({ requests: 2, accepted: 2 });
		expect(session.undoCount).toBe(2);
	});

	it('keeps previews local and counts a rejected request without adding history', () => {
		const session = createSession(id, () => {});
		const before = session.value;
		session.preview(target);
		expect(session.value).toBe(before);
		expect(session.counts).toEqual({ previews: 1, requests: 0, accepted: 0 });
		session.rejectNext = true;
		session.edit(target);
		expect(session.value).toBe(before);
		expect(session.recent[0]).toEqual({ outcome: 'Rejected', value: target });
		expect(session.counts).toEqual({ previews: 1, requests: 1, accepted: 0 });
		expect(session.undoCount).toBe(0);
		session.edit(target);
		expect(session.value).toBe(target);
		session.undo();
		expect(session.value).toBe(before);
		expect(session.counts).toEqual({ previews: 1, requests: 2, accepted: 1 });
		expect(session.undoCount).toBe(0);
	});

	it('tells an agent when to list the property again during a human edit', async () => {
		const session = createSession(id, () => {});
		const [list] = session.commands;
		async function inspect() {
			return (await list.handler({ limit: 10, offset: 0 }, agent)).data?.controls[0];
		}
		const before = await inspect();
		session.setDraft(true);
		const pending = await inspect();
		expect(pending?.readOnly).toBe(true);
		expect(pending?.description).toMatch(/editing.*control-list/i);
		session.setDraft(false);
		const finished = await inspect();
		expect(finished?.readOnly).toBeFalsy();
		expect(finished?.description).toBe(before?.description);
	});

	it('protects a draft, rejects off-step fills and will not undo a later human edit', async () => {
		const session = createSession(id, () => {});
		const [list, set, restore] = session.commands;
		async function fill(value: number) {
			const rev = (await list.handler({ limit: 10, offset: 0 }, agent)).data?.controls[0]?.rev;
			if (!rev) throw new Error('Expected the registered property.');
			return set.handler({ values: [{ id, rev, value }] }, agent);
		}
		session.setDraft(true);
		expect((await fill(target)).success).toBe(false);
		session.setDraft(false);
		expect((await fill(target + 0.25)).success).toBe(false);
		expect(session.counts.requests).toBe(0);
		const change = await fill(target);
		const after = change.data?.changed[0];
		if (!after) throw new Error('Missing changed control.');
		session.edit(target + 1);
		const result = await restore.handler({ controls: [{ id, rev: after.rev }] }, agent);
		expect(result.data?.skipped).toMatchObject([{ id, reason: 'changed' }]);
		expect(session.value).toBe(target + 1);
		session.undo();
		expect(session.value).toBe(target);
		expect(session.counts.requests).toBe(2);
	});
});
