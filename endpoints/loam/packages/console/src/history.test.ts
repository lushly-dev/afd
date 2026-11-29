import { describe, expect, it } from 'vitest';
import {
	createHistoryEntry,
	formatDuration,
	readActivityEvents,
	summarizeInput,
} from './history.js';

describe('console call history and scoped activity (P5-B8)', () => {
	it('summarizes inputs concisely and redacts sensitive keys', () => {
		expect(summarizeInput({})).toBe('(no input)');
		expect(summarizeInput({ nodeId: 'root', format: 'css', depth: 2 })).toBe(
			'nodeId: "root", format: "css", depth: 2'
		);
		expect(
			summarizeInput({
				nodeId: 'root',
				apiKey: 'sk-secret-1234',
				authToken: 'tok-999',
				password: 'hunter2',
			})
		).toBe('nodeId: "root", apiKey: [redacted], authToken: [redacted], password: [redacted]');
		expect(summarizeInput({ items: [1, 2, 3], nested: { a: 1, b: 2 } })).toBe(
			'items: [3 items], nested: {a, b}'
		);
	});

	it('records invocation history entries with cloned inputs and error codes', () => {
		const input = { nodeId: 'root' };
		const ok = createHistoryEntry(1, 'violet-node-list', input, 1_000, 1_042, {
			success: true,
			data: { nodes: [] },
		});
		input.nodeId = 'mutated';
		expect(ok.command).toBe('violet-node-list');
		expect(ok.input).toEqual({ nodeId: 'root' });
		expect(ok.durationMs).toBe(42);
		expect(ok.success).toBe(true);
		expect(ok.errorCode).toBeUndefined();

		const err = createHistoryEntry(2, 'violet-export', {}, 1_000, 2_500, {
			success: false,
			error: { code: 'NODE_NOT_FOUND', message: 'Missing' },
		});
		expect(err.success).toBe(false);
		expect(err.errorCode).toBe('NODE_NOT_FOUND');
		expect(formatDuration(err.durationMs)).toBe('1.50 s');
		expect(formatDuration(15)).toBe('15 ms');
	});

	it('reads scoped event-list rows as text only without raw inputs', () => {
		const events = readActivityEvents([
			{
				id: 'ev_1',
				kind: 'mount-mutated',
				command: 'violet-node-create',
				actor: 'agent:copilot',
				onBehalfOf: 'ada',
				at: 1_700_000_000_000,
				scope: { workspace: 'personal', project: 'prj_1' },
				input: { secret: 'never-read' },
			},
			null,
			{ kind: '', command: '' },
		]);
		expect(events).toHaveLength(1);
		expect(events[0]).toMatchObject({
			id: 'ev_1',
			kind: 'mount-mutated',
			command: 'violet-node-create',
			actor: 'agent:copilot (for ada)',
			scope: 'personal / prj_1',
		});
		expect(JSON.stringify(events)).not.toContain('never-read');
	});
});
