/**
 * @fileoverview How each agent's call goes, as it goes (#5635): for the person who works beside an agent, in Loam or
 * outside it. One line per call, whose state changes: a call that asked goes on under the same id once the person has
 * answered, and one that went on as a task until the task ends. A message names the command and the one thing it acts on,
 * by id, and never holds what the call was given or what it answered: the journal has those, with its redaction.
 *
 * It watches and decides nothing. No call waits for it, and whatever goes wrong here is reported and leaves the call as
 * it was.
 */

import type { AuthAdapter } from '@lushly-dev/afd-auth';
import type { CommandContext, CommandResult } from '@lushly-dev/afd-core';
import type { ConfirmationRecordV1 } from '@lushly-dev/loam-sdk';
import type { DataAdapter } from '@lushly-dev/local-db';
import type { AppCommandDeps } from '../apps/app-commands.js';
import type { KernelFieldContext } from '../context-fields.js';
import type { CopilotParts } from '../copilot/deps.js';
import type { CopilotTraceV1 } from '../copilot/types.js';
import { AGENT_MEMBER_PREFIX } from '../scope/access.js';
import { stateNow } from '../scope/phase4-records.js';
import type { ActivityAgentV1, ActivityStateV1, ActivityV1 } from '../types.js';

/** `inbound/index.ts`'s `INBOUND_AGENT`, which a test holds this to: importing it would load the endpoint's chunk. */
export const OUTSIDE_AGENT = 'loam-inbound';

/** How many calls that wait, for the person or a task, are followed at once: the oldest is let go first. */
export const FOLLOWED_MAX = 200;

/** How an automation's calls are signed (`automations/automation-executor.ts`): a person's own, made in advance. */
const AUTOMATION = 'automation:';

/** How long to wait before looking again at a question that lapsed with no end on record. */
const LOOK_AGAIN_MS = 60_000;

/** Its answer to a yes for several questions at once, of which this one must be asked alone: the question goes on. */
const STILL_ASKED = 'CONFIRMATION_GROUP_INDIVIDUAL_REQUIRED';

/** The confirmations' gate's own word on a call (`settings/confirmation-parts.ts`), which no server or caller can set. */
const RAISED = Symbol.for('dev.loam/raised');
const STORED = Symbol.for('dev.loam/stored');
/** The outside connection's page-local handle (`kernel.ts`, #6152). */
const CONNECTION = Symbol.for('dev.loam/connection');

/** One call, and what each message says of it throughout. */
interface Line {
	call: Omit<ActivityV1, 'state' | 'at'>;
	/** Who was signed in when it was made: nobody else is told of it. */
	person: string | undefined;
	/** Whether it is `task-start`: no other command's word on a task is the kernel's own. */
	starts: boolean;
}

/** A line while its call runs. */
interface Running {
	line: Line;
	/** Whether every gate let it through, so its command ran. */
	reached: boolean;
	/** The question whose answer this run is. */
	answers?: string;
}

/** A line whose question waits for the person. */
interface Held {
	line: Line;
	/** When to look at its record. */
	expiresAt: number;
	/** Why the run the person confirmed was stopped before its command, when this page made it. */
	stopped?: string | undefined;
}

/** What the feed reads of the kernel whose calls it follows. */
export interface ActivityDeps extends Pick<AppCommandDeps, 'apps'> {
	auth: AuthAdapter;
	store: DataAdapter;
	clock?: { now(): number };
	definitionOf?(name: string): { title?: string } | undefined;
	/** Whether the kernel is disposed: nothing is asked of its store after. */
	disposed?(): boolean;
}

export interface ActivityFeed {
	subscribe(listener: (message: ActivityV1) => void): () => void;
	/** Run a call, telling of it when it is an agent's own. */
	follow(
		name: string,
		input: unknown,
		context: CommandContext,
		run: () => Promise<CommandResult>
	): Promise<CommandResult>;
	/** Every gate let the call through, so its command runs now. */
	reached(context: CommandContext): void;
	/** The confirmations' own word that a question was answered, withdrawn, or shown again changed as `replacedBy`. */
	settled(...told: Parameters<CopilotParts['observe']>): void;
	/** The questions as a hosted Loam's server has them now. */
	refreshed(rows: Parameters<CopilotParts['recheck']>[0]): void;
}

/** An id, to find a thing by: the characters ids are made of, so words in a sentence never pass. */
function idOf(value: unknown): string | undefined {
	const text = typeof value === 'number' ? String(value) : value;
	return typeof text === 'string' && /^[\w.:/@#~+=%-]{1,128}$/.test(text) ? text : undefined;
}

const own = (value: unknown, key: string): unknown =>
	typeof value === 'object' && value !== null && Object.hasOwn(value, key)
		? (value as Record<string, unknown>)[key]
		: undefined;

/** `picture-list` as "Picture list". */
const wordsOf = (name: string): string => {
	const words = name.replaceAll(/[-_.]+/g, ' ').trim();
	return words.charAt(0).toUpperCase() + words.slice(1);
};

/** Which agent it is. An outside client's name, and an agent's from a host's own call, is that agent's own word. */
function agentOf(
	id: string,
	trace: CopilotTraceV1 | undefined,
	connection?: string
): ActivityAgentV1 {
	const member = id.startsWith(AGENT_MEMBER_PREFIX);
	if (trace?.delegation !== undefined)
		return {
			kind: 'specialist',
			delegation: trace.delegation,
			...(member ? { member: id } : {}),
		};
	if (id === 'copilot') return { kind: 'copilot' };
	if (member) return { kind: 'member', member: id };
	const handle = connection ? { connection } : {};
	if (id === OUTSIDE_AGENT) return { kind: 'outside', ...handle };
	const named = `${OUTSIDE_AGENT}-`;
	return {
		kind: 'outside',
		client: id.startsWith(named) ? id.slice(named.length) : id,
		...handle,
	};
}

/** The kernel's own commands that say how a task goes. */
const TASK_READS = /^task-(settle|get|list|cancel)$/;

/** The last word on a task, from the state it settled in. */
const TASK_ENDS: Readonly<Record<string, ActivityStateV1>> = {
	completed: 'done',
	cancelled: 'stopped',
	failed: 'failed',
	unreadable: 'failed',
};

export function createActivityFeed(deps: ActivityDeps): ActivityFeed {
	const listeners = new Set<(message: ActivityV1) => void>();
	/** The calls that run now. */
	const running = new WeakMap<object, Running>();
	/** By the question's id, the calls that wait for the person; by the task's, those that go on as one. */
	const asked = new Map<string, Held>();
	const tasks = new Map<string, Line>();
	let timer: ReturnType<typeof setTimeout> | undefined;

	const report = (cause: unknown): void => {
		(globalThis as { reportError?(error: unknown): void }).reportError?.(cause);
	};
	const now = (): number => deps.clock?.now() ?? Date.now();
	const person = (): string | undefined => {
		const session = deps.auth.getSession();
		return session.status === 'authenticated' ? session.user.id : undefined;
	};
	/** After the call's own step, in order: no listener runs inside a gate, or holds up what the call does next. */
	const tell = (line: Line, state: ActivityStateV1, more: Partial<ActivityV1> = {}): void => {
		const message: ActivityV1 = { ...line.call, ...more, state, at: now() };
		queueMicrotask(() => {
			if (line.person !== person()) return;
			for (const listener of [...listeners]) {
				try {
					listener(structuredClone(message));
				} catch (cause) {
					report(cause);
				}
			}
		});
	};
	const keep = <T>(held: Map<string, T>, id: string, value: T): void => {
		held.set(id, value);
		if (held.size > FOLLOWED_MAX) held.delete(held.keys().next().value as string);
	};

	/**
	 * What to say of a call, or undefined for one no agent made itself: a person's, their automation's, an app's, or one
	 * inside another.
	 */
	function callOf(name: string, input: unknown, context: CommandContext): Running | undefined {
		const fields = context as KernelFieldContext & {
			confirmation?: string;
			trace?: CopilotTraceV1;
		};
		if (context.actor?.kind !== 'agent' || context.actor.id?.startsWith(AUTOMATION))
			return undefined;
		if (fields.parent !== undefined || fields.caller !== undefined) return undefined;
		// The same line goes on once the person has answered.
		const first = fields.confirmation === undefined ? undefined : asked.get(fields.confirmation);
		if (first) return { line: first.line, reached: false, answers: fields.confirmation };
		const starts = name === 'task-start';
		const apps = deps.apps();
		// `task-start` is told as the command it starts, when there is such a command: until then it is only words.
		const target = starts ? own(input, 'command') : undefined;
		const known =
			typeof target === 'string' &&
			(apps.owners.has(target) || deps.definitionOf?.(target) !== undefined);
		const command = known ? target : name;
		const given = known ? own(input, 'input') : input;
		const owner = apps.owners.get(command);
		const prefix = owner ? `${owner.instance}-` : '';
		const bare = command.startsWith(prefix) ? command.slice(prefix.length) : command;
		const key = apps.actsOn?.(command);
		const item = key === undefined ? undefined : idOf(own(given, key));
		// A connected app's `document` is its own word, never a Loam document's id.
		const document = owner?.recorded ? undefined : idOf(own(given, 'document'));
		const who = person();
		const rawConnection = (context as unknown as Record<symbol, unknown>)[CONNECTION];
		const resolvedConnection =
			typeof rawConnection === 'function'
				? (rawConnection as (person: string | undefined) => unknown)(who)
				: rawConnection;
		const connection =
			typeof resolvedConnection === 'string' && resolvedConnection !== ''
				? resolvedConnection
				: undefined;
		const call = {
			call: context.traceId ?? '',
			command,
			title: deps.definitionOf?.(command)?.title ?? wordsOf(owner?.tool ?? bare),
			agent: agentOf(context.actor.id ?? '', fields.trace, connection),
			...(owner ? { instance: owner.instance } : {}),
			...(document !== undefined ? { document } : {}),
			...(item !== undefined ? { item } : {}),
		};
		return { line: { call, person: who, starts }, reached: false };
	}

	/** The scope the chain settled on, which every word of the call says from then on. */
	function scoped({ line }: Running, context: CommandContext): void {
		const { scope } = context as KernelFieldContext;
		if (scope) line.call.scope = scope;
	}

	/** The last state of a call that ran, or that it goes on as a task. */
	function ran(line: Line, result: { success?: unknown; data?: unknown }): void {
		const task = line.starts && result.success === true ? own(result.data, 'task') : undefined;
		const id = own(task, 'id');
		if (typeof id !== 'string') {
			tell(line, result.success === true ? 'done' : 'failed');
			return;
		}
		const end = TASK_ENDS[String(own(task, 'state'))];
		if (!end) keep(tasks, id, line);
		tell(line, end ?? 'working', { task: id });
	}

	/** What the chain made of a call. */
	function ended(entry: Running, context: CommandContext, result: CommandResult): void {
		const { line, reached, answers } = entry;
		const raised = (context as unknown as Record<symbol, unknown>)[RAISED];
		scoped(entry, context);
		// Asked here, or by the server a hosted Loam's own agent's call went to.
		if (typeof raised === 'string' && result.error?.code === 'CONFIRMATION_PENDING')
			waits(line, raised, own(result.error.details, 'expiresAt'));
		else if (reached) ran(line, result);
		// Nothing ran. A confirmed run that was stopped on its way is told as the kernel settles its question: declined,
		// withdrawn, confirmed for nothing, or shown again.
		else if (answers !== undefined) {
			const held = asked.get(answers);
			const code = result.error?.code ?? '';
			if (held && !result.success && code !== STILL_ASKED) held.stopped = code;
		}
		// An earlier call's stored outcome is that call's to tell.
		else if (!result.success && !(STORED in result))
			tell(line, 'refused', result.error ? { code: result.error.code } : {});
	}

	/** It waits for the person: told once, though the agent asks again while the same question waits. */
	function waits(line: Line, notification: string, until: unknown): void {
		if (asked.has(notification)) return;
		const expiresAt = typeof until === 'number' ? until : now() + LOOK_AGAIN_MS;
		// A hosted Loam's question may be answered on another device: this page's copy of it is given time to hear.
		const heard = notification.startsWith('sntf_') ? LOOK_AGAIN_MS : 0;
		keep(asked, notification, { line, expiresAt: expiresAt + heard });
		tell(line, 'asked', { notification, ...(typeof until === 'number' ? { expiresAt } : {}) });
		arm();
	}

	/** A question's end, unless this page ran its call, which told its own. */
	function over(id: string, record: Pick<ConfirmationRecordV1, 'result' | 'state'>): void {
		const held = asked.get(id);
		if (!held) return;
		asked.delete(id);
		const { line, stopped } = held;
		// Another page ran one that was confirmed, and left what came of it, or declined with why a gate stopped it. A
		// failure a server's hold ended in does not say whether the call was sent, so it is never told as one that was not.
		const code = stopped ?? own(own(record.result, 'error'), 'code');
		if (record.state === 'confirmed' && stopped === undefined) ran(line, Object(record.result));
		else
			tell(line, 'refused', {
				notification: id,
				...(typeof code === 'string' && code !== '' ? { code } : {}),
			});
	}

	/** Look at each question as it lapses: nothing else says so, nor that another tab answered it. */
	function arm(): void {
		clearTimeout(timer);
		if (asked.size === 0) return;
		const next = Math.min(...[...asked.values()].map(({ expiresAt }) => expiresAt));
		timer = setTimeout(
			() => void lapsed().catch(report).finally(arm),
			Math.max(0, next - now()) + 1
		);
		(timer as { unref?(): void }).unref?.();
	}
	async function lapsed(): Promise<void> {
		if (deps.disposed?.()) return asked.clear();
		const at = now();
		for (const [id, held] of [...asked]) {
			if (held.expiresAt > at) continue;
			// Unless the record says how it ended: its read may fail, and one answered in time may still run in another page.
			held.expiresAt = at + LOOK_AGAIN_MS;
			const row = await deps.store.get<{ confirmation: ConfirmationRecordV1; claim?: unknown }>(
				'notification',
				id
			);
			const state = row ? stateNow(row.confirmation, at) : 'expired';
			if (state === 'pending')
				held.expiresAt = (row as { confirmation: { expiresAt: number } }).confirmation.expiresAt;
			else if (state !== 'expired' || row?.claim === undefined)
				over(id, { state, result: row?.confirmation.result });
		}
	}

	/** What the kernel's own answer says of tasks, one of which another page may have seen end. */
	function tasksIn(name: string, input: unknown, data: unknown): void {
		const { tasks: listed } = Object(data) as { tasks?: unknown };
		const told =
			name === 'task-settle'
				? [{ id: own(input, 'task'), state: own(input, 'state') }]
				: Array.isArray(listed)
					? listed
					: [own(data, 'task')];
		for (const each of told) {
			const id = String(own(each, 'id'));
			const line = tasks.get(id);
			const end = TASK_ENDS[String(own(each, 'state'))];
			if (line && end && tasks.delete(id)) tell(line, end, { task: id });
		}
	}

	return {
		subscribe(listener) {
			listeners.add(listener);
			return () => {
				listeners.delete(listener);
				if (listeners.size > 0) return;
				asked.clear();
				tasks.clear();
				arm();
			};
		},
		async follow(name, input, context, run) {
			if (listeners.size === 0) return run();
			let entry: Running | undefined;
			try {
				entry = callOf(name, input, context);
				if (entry) running.set(context, entry);
			} catch (cause) {
				report(cause);
			}
			let result: CommandResult;
			try {
				result = await run();
			} catch (thrown) {
				if (entry) {
					const { line, reached, answers } = entry;
					if (answers !== undefined) asked.delete(answers);
					if (reached) tell(line, 'failed');
					else tell(line, 'refused', answers !== undefined ? { notification: answers } : {});
				}
				throw thrown;
			}
			try {
				if (entry) ended(entry, context, result);
				if (result.success && TASK_READS.test(name)) tasksIn(name, input, result.data);
			} catch (cause) {
				report(cause);
			}
			return result;
		},
		reached(context) {
			const entry = running.get(context);
			if (!entry) return;
			entry.reached = true;
			// This page runs what was asked, so its end is the run's.
			if (entry.answers !== undefined) asked.delete(entry.answers);
			scoped(entry, context);
			tell(entry.line, 'started');
		},
		settled(event, row, replacedBy) {
			const held = asked.get(row.id);
			if (!held || event === 'asked') return;
			if (replacedBy) {
				asked.delete(row.id);
				waits(held.line, replacedBy.id, replacedBy.confirmation.expiresAt);
			} else over(row.id, { state: event, result: own(row.confirmation, 'result') });
		},
		refreshed(rows) {
			for (const { id, confirmation } of rows as ReadonlyArray<{
				id: string;
				confirmation?: ConfirmationRecordV1;
			}>)
				if (confirmation && confirmation.state !== 'pending') over(id, confirmation);
		},
	};
}

/** The feed, hearing how each question ends from the copilot's two ears for it, which the kernel calls by name. */
export function openFeed(
	copilot: Pick<CopilotParts, 'observe' | 'recheck'>,
	deps: ActivityDeps
): ActivityFeed {
	const feed = createActivityFeed(deps);
	const { observe, recheck } = copilot;
	copilot.observe = (...told) => {
		feed.settled(...told);
		return observe(...told);
	};
	copilot.recheck = (rows) => {
		feed.refreshed(rows);
		recheck(rows);
	};
	return feed;
}
