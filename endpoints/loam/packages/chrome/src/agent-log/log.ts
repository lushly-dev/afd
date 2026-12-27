/**
 * @lushly-dev/loam-chrome/agent-log: what agents outside Loam did since the page opened (#5745), kept for the tab beside
 * the copilot: one line per call, changed in place as `kernel.activity` tells of it. It keeps no more than that says: what
 * a call was given is in the journal, under the line's id. The desktop's page loads it before it takes the first
 * call, so none goes unseen whether or not the panel is open.
 */

import type { ActivityV1, InboundConnectionRowV1, LoamKernel } from '@lushly-dev/loam-kernel';
import { agentName } from '@lushly-dev/loam-kernel/owner-title';

/** How many lines are kept: the oldest that ended goes first. */
export const LINES_MAX = 200;

/** An agent quiet for this long starts to work anew with its next call. */
export const QUIET_MS = 5 * 60_000;

export type AgentLogKernelV1 = Pick<LoamKernel, 'call' | 'subscribe' | 'activity'>;

/** One call by an agent outside Loam. */
export interface AgentLineV1 extends Omit<ActivityV1, 'agent'> {
	/** The agent, by the name it gives itself. */
	agent: string;
	/** Page-local opaque handle from `ActivityV1.agent.connection` (#6152); never rendered in the DOM. */
	connection?: string;
	startedAt: number;
}

export interface AgentLogChangeV1 {
	/** The line that is new or changed. Absent when every line went. */
	line?: AgentLineV1;
	/** The first call after a quiet time, so an agent starts to work. */
	starts?: boolean;
	/** No line changed, but where the connected agents work may have: `connection-list` says (#5682). */
	connections?: true;
}

/** One connection in the person's words. */
export interface PlaceV1 {
	who: string;
	at: string;
	used: string;
	state: InboundConnectionRowV1['state'];
}

const time = new Intl.DateTimeFormat(undefined, { timeStyle: 'short' });
const day = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });

/** One connected agent's display name, and whether another connected agent shares its base name (#6152). */
export interface NamedConnectionV1 {
	who: string;
	twin: boolean;
}

/** How one call line names its agent on the summary line and in open details (#6152). */
export interface ResolvedAgentV1 {
	where: string;
	detail: string;
	twin: boolean;
}

function namedRows(
	rows: readonly Pick<InboundConnectionRowV1, 'client' | 'number'>[]
): NamedConnectionV1[] {
	const names = rows.map(({ client }) => agentName(client));
	return rows.map(({ number }, index) => {
		const name = names[index] as string;
		const twin = names.indexOf(name) !== names.lastIndexOf(name);
		return { who: twin ? `${name} (${number})` : name, twin };
	});
}

/** Map each connection's opaque handle to its display name, shared with `placeWords` (#6152). */
export function connectionNames(
	rows: readonly Pick<InboundConnectionRowV1, 'connection' | 'client' | 'number'>[]
): Map<string, NamedConnectionV1> {
	const named = namedRows(rows);
	return new Map(
		rows.map(({ connection }, index) => [connection, named[index] as NamedConnectionV1])
	);
}

/** Resolve one line's agent name at draw time from the latest `connection-list` (#6152). */
export function lineAgent(
	line: Pick<AgentLineV1, 'agent' | 'connection'>,
	connections: ReadonlyMap<string, NamedConnectionV1>,
	gone: boolean
): ResolvedAgentV1 {
	const found = line.connection === undefined ? undefined : connections.get(line.connection);
	if (found) return { where: found.who, detail: found.who, twin: found.twin };
	return {
		where: line.agent,
		detail:
			gone && line.connection !== undefined
				? `${line.agent} (this agent is no longer in the list)`
				: line.agent,
		twin: false,
	};
}

/** The outside tab's name: the agent's own while one works here, and one name for all once there are more. */
export function tabWords(lines: readonly AgentLineV1[]): string {
	const agents = new Set(lines.map(({ agent, connection }) => connection ?? agent));
	return agents.size === 1 ? (lines[0]?.agent ?? 'Outside agents') : 'Outside agents';
}

/**
 * Where each connection works, in words. Those whose names read alike have their numbers, in brackets, and a project's
 * name is in quotation marks: a client's name can hold neither, and a project may be named for the workspace.
 */
export function placeWords(
	rows: readonly InboundConnectionRowV1[],
	now: number = Date.now()
): PlaceV1[] {
	const named = namedRows(rows);
	const today = new Date(now).toDateString();
	return rows.map(({ state, project, usedAt }, index) => ({
		who: (named[index] as NamedConnectionV1).who,
		at: project
			? `Works in “${project.name}”`
			: state === 'workspace'
				? 'Works in the workspace'
				: 'Has no project: ask it to choose one',
		used: `Last used ${(new Date(usedAt).toDateString() === today ? time : day).format(usedAt)}`,
		state,
	}));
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
				// A project's new name, or who may enter it. A query changes nothing, and the list is read by one.
				else if (event.success && event.mutation && event.command.startsWith('project-'))
					this.connected();
			});
			await this.#kernel.activity?.subscribe((message) => this.#hear(message));
		})();
		return this.#listening;
	}

	subscribe(listener: (change: AgentLogChangeV1) => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	/** An agent connected or ran a tool, which may have been to say where it works. */
	connected(): void {
		this.#tell({ connections: true });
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
		const line: AgentLineV1 = {
			...said,
			agent: agentName(agent.client),
			...(agent.connection !== undefined ? { connection: agent.connection } : {}),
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
