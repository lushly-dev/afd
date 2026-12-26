/** What the log beside the copilot keeps of the calls agents outside Loam make (#5745). */

import type { ActivityV1, KernelEvent } from '@lushly-dev/loam-kernel';
import { describe, expect, it } from 'vitest';
import {
	AgentLog,
	type AgentLogChangeV1,
	type AgentLogKernelV1,
	agentLogOf,
	agentName,
	LINES_MAX,
	QUIET_MS,
} from './log.js';

function hearing() {
	const heard = new Set<(message: ActivityV1) => void>();
	const events = new Set<(event: KernelEvent) => void>();
	const kernel = {
		activity: {
			subscribe: async (listener: (message: ActivityV1) => void) => {
				heard.add(listener);
				return () => heard.delete(listener);
			},
		},
		subscribe: (listener: (event: KernelEvent) => void) => {
			events.add(listener);
			return () => events.delete(listener);
		},
	} as unknown as AgentLogKernelV1;
	const log = new AgentLog(kernel);
	const changes: AgentLogChangeV1[] = [];
	log.subscribe((change) => changes.push(change));
	return {
		log,
		changes,
		heard,
		say(call: string, state: ActivityV1['state'], more: Partial<ActivityV1> = {}) {
			const message = {
				call,
				state,
				at: 1_000,
				command: 'pictures-picture-make',
				title: 'Make a picture',
				agent: { kind: 'outside', client: 'claude-code' },
				...more,
			} as ActivityV1;
			for (const listener of heard) listener(message);
		},
		event(event: Partial<KernelEvent>) {
			for (const listener of events) listener(event as KernelEvent);
		},
	};
}

describe('the log of what agents outside Loam do (#5745)', () => {
	it('keeps one line for each call, changed in place until it ends', async () => {
		const { log, say } = hearing();
		await log.listen();
		say('a', 'asked', { notification: 'ntf_1' });
		say('b', 'started', { at: 2_000 });
		say('a', 'started', { at: 3_000 });
		say('a', 'done', { at: 4_000 });
		expect(log.lines).toMatchObject([
			{ call: 'a', state: 'done', agent: 'Claude Code', startedAt: 1_000, at: 4_000 },
			{ call: 'b', state: 'started', startedAt: 2_000 },
		]);
		// The question is over, so its line no longer names it.
		expect(log.lines[0]).not.toHaveProperty('notification');
	});

	it('leaves out what Loam’s own agent does, whose conversation shows it', async () => {
		const { log, say } = hearing();
		await log.listen();
		say('a', 'started', { agent: { kind: 'copilot' } });
		say('b', 'started', { agent: { kind: 'specialist', delegation: 'd' } });
		say('c', 'started', { agent: { kind: 'member', member: 'agt_1' } });
		expect(log.lines).toEqual([]);
	});

	it('says when an agent starts to work: its first call, and the first after a quiet time', async () => {
		const { log, changes, say } = hearing();
		await log.listen();
		changes.length = 0;
		say('a', 'started');
		say('a', 'done', { at: 1_100 });
		say('b', 'started', { at: 1_100 + QUIET_MS });
		say('c', 'started', { at: 1_101 + 2 * QUIET_MS });
		expect(changes.map(({ line, starts }) => [line?.call, line?.state, starts])).toEqual([
			['a', 'started', true],
			['a', 'done', false],
			['b', 'started', false],
			['c', 'started', true],
		]);
	});

	it('listens once, and settles once agents may connect', async () => {
		const { log, heard } = hearing();
		let served = false;
		void log.served.then(() => {
			served = true;
		});
		await Promise.all([log.listen(), log.listen()]);
		expect([served, heard.size]).toEqual([false, 1]);
		log.serve();
		await log.served;
		expect(served).toBe(true);
	});

	it('forgets every line when another person comes', async () => {
		const { log, say, event } = hearing();
		await log.listen();
		const changes: Array<Partial<KernelEvent>> = [
			{ command: 'session-settle', success: true, actorChanged: true },
			{ command: 'auth-sign-out', success: true },
		];
		for (const change of changes) {
			say('a', 'started');
			event({ command: 'app-open', success: true });
			event({ command: 'auth-sign-in', success: false });
			expect(log.lines).toHaveLength(1);
			event(change);
			expect(log.lines).toEqual([]);
		}
	});

	it('lets the oldest call that ended go first, once there are too many', async () => {
		const { log, say } = hearing();
		await log.listen();
		say('waits', 'asked');
		for (let i = 0; i < LINES_MAX; i++) say(`c${i}`, 'done');
		expect(log.lines).toHaveLength(LINES_MAX);
		expect(log.lines.slice(0, 2).map(({ call }) => call)).toEqual(['waits', 'c1']);
	});

	it('is one log for each kernel', () => {
		const kernel = {} as AgentLogKernelV1;
		expect(agentLogOf(kernel)).toBe(agentLogOf(kernel));
		expect(agentLogOf(kernel)).not.toBe(agentLogOf({} as AgentLogKernelV1));
	});

	it('names an agent as it names itself, but never as Loam or its copilot', () => {
		expect(
			['claude-code', 'claude-ai', 'codex-mcp-client', 'cursor', undefined, 'mcp'].map(agentName)
		).toEqual(['Claude Code', 'Claude AI', 'Codex', 'Cursor', 'Outside agent', 'Outside agent']);
		expect(['loam', 'loam-agent', 'copilot', 'the-copilot'].map(agentName)).toEqual(
			Array(4).fill('Outside agent')
		);
	});
});
