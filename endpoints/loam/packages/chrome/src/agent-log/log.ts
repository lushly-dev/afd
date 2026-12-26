/**
 * @lushly-dev/loam-chrome/agent-log: what agents outside Loam did since the page opened (#5745), kept for the tab beside
 * the copilot: one line per call, changed in place as `kernel.activity` tells of it. It keeps no more than that says: what
 * a call was given is in the journal, under the line's id. The desktop's page loads it before it takes the first
 * call, so none goes unseen whether or not the panel is open.
 */

import type { ActivityV1, LoamKernel } from '@lushly-dev/loam-kernel';
import { saysShellName } from '@lushly-dev/loam-kernel/owner-title';

/** How many lines are kept: the oldest that ended goes first. */
export const LINES_MAX = 200;

/** An agent quiet for this long starts to work anew with its next call. */
export const QUIET_MS = 5 * 60_000;

export type AgentLogKernelV1 = Pick<LoamKernel, 'call' | 'subscribe' | 'activity'>;

/** One call by an agent outside Loam. */
export interface AgentLineV1 extends Omit<ActivityV1, 'agent'> {
	/** The agent, by the name it gives itself. */
	agent: string;
	startedAt: number;
}

export interface AgentLogChangeV1 {
	/** The line that is new or changed. Absent when every line went. */
	line?: AgentLineV1;
	/** The first call after a quiet time, so an agent starts to work. */
	starts?: boolean;
}

/** What an agent that gives no name, or one that is not its to give, is called. */
export const UNNAMED_AGENT = 'Outside agent';

/** An agent's name as words: `claude-code`, the endpoint's form of what it calls itself, is "Claude Code". */
export function agentName(client: string | undefined): string {
	const words = (client ?? '')
		.split('-')
		.filter((word) => word !== '' && !/^(mcp|client|cli)$/.test(word))
		.map((word) => (word === 'ai' ? 'AI' : word.charAt(0).toUpperCase() + word.slice(1)));
	const name = words.join(' ');
	return name === '' || saysShellName(name) || /\bcopilot\b/i.test(name) ? UNNAMED_AGENT : name;
}

/** Whether the call goes on: it runs, or waits for the person. */
export const goesOn = ({ state }: Pick<AgentLineV1, 'state'>): boolean =>
	state === 'started' || state === 'working' || state === 'asked';

export class AgentLog {
	readonly #kernel: AgentLogKernelV1;
	readonly #lines = new Map<string, AgentLineV1>();
	readonly #listeners = new Set<(change: AgentLogChangeV1) => void>();
	/** When an agent last did something. */
	#last = Number.NEGATIVE_INFINITY;
	#listening: Promise<void> | undefined;
	#serves: () => void = () => {};
	/** Settles once this Loam takes agents from outside. Until then, and where it never does, their log has no place. */
	readonly served = new Promise<void>((resolve) => {
		this.#serves = resolve;
	});

	constructor(kernel: AgentLogKernelV1) {
		this.#kernel = kernel;
	}

	/** The calls, oldest first. */
	get lines(): readonly AgentLineV1[] {
		return [...this.#lines.values()];
	}

	/** This Loam takes agents from outside, so what they do has a place to show. */
	serve(): void {
		this.#serves();
	}

	/** Hear what outside agents do from now on. Resolves once it listens. */
	listen(): Promise<void> {
		this.#listening ??= (async () => {
			this.#kernel.subscribe((event) => {
				// The next person never sees what the last one's agents did.
				if (event.actorChanged || (event.success && /^auth-sign-(in|out)$/.test(event.command)))
					this.#clear();
			});
			await this.#kernel.activity?.subscribe((message) => this.#hear(message));
		})();
		return this.#listening;
	}

	subscribe(listener: (change: AgentLogChangeV1) => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	#tell(change: AgentLogChangeV1): void {
		for (const listener of [...this.#listeners]) listener(change);
	}

	#clear(): void {
		this.#lines.clear();
		this.#last = Number.NEGATIVE_INFINITY;
		this.#tell({});
	}

	#hear(message: ActivityV1): void {
		const { agent, ...said } = message;
		// Loam's own agent shows its calls in its conversation.
		if (agent.kind !== 'outside') return;
		const before = this.#lines.get(said.call);
		const line = {
			...said,
			agent: agentName(agent.client),
			startedAt: before?.startedAt ?? said.at,
		};
		this.#lines.set(said.call, line);
		const starts = before === undefined && said.at - this.#last > QUIET_MS;
		this.#last = said.at;
		if (this.#lines.size > LINES_MAX) {
			const oldest = [...this.#lines.values()].find((each) => !goesOn(each)) ?? this.lines[0];
			if (oldest) this.#lines.delete(oldest.call);
		}
		this.#tell({ line, starts });
	}
}

const logs = new WeakMap<object, AgentLog>();

/** The one log of what agents outside Loam do in this page's kernel. */
export function agentLogOf(kernel: AgentLogKernelV1): AgentLog {
	const log = logs.get(kernel) ?? new AgentLog(kernel);
	logs.set(kernel, log);
	return log;
}
