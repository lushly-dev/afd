/** What the log beside the copilot keeps of the calls agents outside Loam make (#5745). */

import type { ActivityV1, InboundConnectionRowV1, KernelEvent } from '@lushly-dev/loam-kernel';
import { agentName } from '@lushly-dev/loam-kernel/owner-title';
import { describe, expect, it } from 'vitest';
import {
	AgentLog,
	type AgentLogChangeV1,
	type AgentLogKernelV1,
	agentLogOf,
	connectionNames,
	LINES_MAX,
	lineAgent,
	placeWords,
	QUIET_MS,
	tabWords,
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

	it('says that where an agent works may have changed: as one connects or calls, or as a project does (#5682)', async () => {
		const { log, changes, event } = hearing();
		await log.listen();
		log.connected();
		event({ command: 'project-update', success: true, mutation: true });
		expect(changes).toEqual([{ connections: true }, { connections: true }]);
		// A read of the list is no change to it, nor is a call that did nothing.
		event({ command: 'connection-list', success: true, mutation: false });
		event({ command: 'project-list', success: true, mutation: false });
		event({ command: 'project-update', success: false, mutation: true });
		expect(changes).toHaveLength(2);
	});
});

describe('where each outside connection works, in words (#5682)', () => {
	let seq = 0;
	const row = (more: Partial<InboundConnectionRowV1> = {}): InboundConnectionRowV1 => ({
		connection: `con_${String(++seq).padStart(32, '0')}`,
		client: 'claude-code',
		number: 1,
		state: 'workspace',
		project: null,
		usedAt: 0,
		...more,
	});

	it('names each by its own name, numbered once two read alike', () => {
		const atlas = { id: 'prj_1', slug: 'atlas', name: 'Atlas' };
		const words = (rows: InboundConnectionRowV1[]) =>
			placeWords(rows).map(({ who, at }) => `${who}: ${at}`);
		expect(words([row({ state: 'project', project: atlas })])).toEqual([
			'Claude Code: Works in “Atlas”',
		]);
		// One that is left of two keeps its number out of its name.
		expect(words([row({ number: 2 }), row({ client: null, state: 'unset' })])).toEqual([
			'Claude Code: Works in the workspace',
			'Outside agent: Has no project: ask it to choose one',
		]);
		expect(words([row({ number: 2, client: 'claude-code-cli' }), row()])).toEqual([
			'Claude Code (2): Works in the workspace',
			'Claude Code (1): Works in the workspace',
		]);
		// Neither a client's name nor a project's reads as another's number or as the workspace.
		const workspace = { ...atlas, name: 'the workspace' };
		expect(
			words([
				row({ client: 'claude-code-1', state: 'project', project: workspace }),
				row({ number: 2 }),
				row(),
			])
		).toEqual([
			'Claude Code 1: Works in “the workspace”',
			'Claude Code (2): Works in the workspace',
			'Claude Code (1): Works in the workspace',
		]);
	});

	it('says the day too when it was last used on another', () => {
		const now = new Date(2026, 11, 26, 15, 0).getTime();
		const [today, before] = [26, 25].map((day) => new Date(2026, 11, day, 14, 3).getTime());
		// In whatever form this computer's language has.
		const said = (at: number | undefined, options: Intl.DateTimeFormatOptions) =>
			`Last used ${new Intl.DateTimeFormat(undefined, { timeStyle: 'short', ...options }).format(at)}`;
		expect(
			placeWords([row({ usedAt: today }), row({ usedAt: before })], now).map(({ used }) => used)
		).toEqual([said(today, {}), said(before, { dateStyle: 'medium' })]);
	});

	it('resolves each call’s agent name and number at draw time, and notes when a gone agent left the list (#6152)', async () => {
		const { log, say } = hearing();
		await log.listen();
		say('c1', 'done', { agent: { kind: 'outside', client: 'claude-code', connection: 'con_1' } });
		say('c2', 'done', { agent: { kind: 'outside', client: 'claude-code', connection: 'con_2' } });
		say('c3', 'done', { agent: { kind: 'outside', client: 'claude-code' } });
		expect(log.lines.map(({ call, connection }) => [call, connection])).toEqual([
			['c1', 'con_1'],
			['c2', 'con_2'],
			['c3', undefined],
		]);
		expect('connection' in (log.lines[2] ?? {})).toBe(false);

		// Two same-name connections: both numbered and marked as twins.
		const two = connectionNames([
			row({ connection: 'con_2', number: 2 }),
			row({ connection: 'con_1', number: 1 }),
		]);
		expect(lineAgent({ agent: 'Claude Code', connection: 'con_1' }, two, false)).toEqual({
			where: 'Claude Code (1)',
			detail: 'Claude Code (1)',
			twin: true,
		});
		expect(lineAgent({ agent: 'Claude Code', connection: 'con_2' }, two, false)).toEqual({
			where: 'Claude Code (2)',
			detail: 'Claude Code (2)',
			twin: true,
		});

		// Two raw client names that read alike, and two unnamed connections.
		const alike = connectionNames([
			row({ connection: 'con_b', client: 'claude-code-cli', number: 2 }),
			row({ connection: 'con_a', client: 'claude-code', number: 1 }),
			row({ connection: 'con_u2', client: null, number: 2 }),
			row({ connection: 'con_u1', client: null, number: 1 }),
		]);
		expect(lineAgent({ agent: 'Claude Code', connection: 'con_b' }, alike, false)).toEqual({
			where: 'Claude Code (2)',
			detail: 'Claude Code (2)',
			twin: true,
		});
		expect(lineAgent({ agent: 'Outside agent', connection: 'con_u1' }, alike, false)).toEqual({
			where: 'Outside agent (1)',
			detail: 'Outside agent (1)',
			twin: true,
		});

		// One agent left of two drops its number; the gone one keeps plain name on the line and notes it in details only once a post-call list read omits it.
		const oneLeft = connectionNames([row({ connection: 'con_2', number: 2 })]);
		expect(lineAgent({ agent: 'Claude Code', connection: 'con_2' }, oneLeft, false)).toEqual({
			where: 'Claude Code',
			detail: 'Claude Code',
			twin: false,
		});
		expect(lineAgent({ agent: 'Claude Code', connection: 'con_1' }, oneLeft, false)).toEqual({
			where: 'Claude Code',
			detail: 'Claude Code',
			twin: false,
		});
		expect(lineAgent({ agent: 'Claude Code', connection: 'con_1' }, oneLeft, true)).toEqual({
			where: 'Claude Code',
			detail: 'Claude Code (this agent is no longer in the list)',
			twin: false,
		});
		// A sessionless call (no handle) is never marked as gone from the list.
		expect(lineAgent({ agent: 'Claude Code' }, oneLeft, true)).toEqual({
			where: 'Claude Code',
			detail: 'Claude Code',
			twin: false,
		});

		// Tab name switches to "Outside agents" once two distinct connections have made calls.
		expect(tabWords([log.lines[0] as never])).toBe('Claude Code');
		expect(tabWords([log.lines[0] as never, log.lines[1] as never])).toBe('Outside agents');
	});

	it('clarifies in details that this agent is no longer in the list (#6152)', () => {
		const oneLeft = connectionNames([row({ connection: 'con_2', number: 2 })]);
		expect(lineAgent({ agent: 'Claude Code', connection: 'con_1' }, oneLeft, true)).toEqual({
			where: 'Claude Code',
			detail: 'Claude Code (this agent is no longer in the list)',
			twin: false,
		});
	});
});
