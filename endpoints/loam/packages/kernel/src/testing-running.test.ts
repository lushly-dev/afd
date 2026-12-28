/**
 * A replay of a question withdrawn, or answered again, while the call its first confirm started still ran (#5834): the
 * second action is answered as it was live, the call runs once, and a journal whose second answer was changed, or whose
 * confirmed run is not in it, still stops.
 */
import { MockAuthAdapter } from '@lushly-dev/afd-auth';
import {
	type CommandResult,
	failure,
	type JournalEntry,
	MemoryJournalSink,
} from '@lushly-dev/afd-core';
import type { ManifestV6, ProjectionV5 } from '@lushly-dev/loam-manifest';
import { type AppCallContextV1, defineApp } from '@lushly-dev/loam-sdk';
import { MemoryAdapter } from '@lushly-dev/local-db';
import { afterEach, describe, expect, it } from 'vitest';
import {
	data,
	disposeAll,
	type SetupOptions,
	send,
	setup,
	trust,
} from './copilot/fixtures/trusted-app.js';
import type { CopilotConfirmationCardV1 } from './copilot/types.js';
import { createInboundDispatcher } from './inbound/index.js';
import { createKernelParts } from './kernel.js';
import {
	createFixedEnvironment,
	createFixturePorts,
	NOTIFICATION_TABLE,
	type ReplayKernelOptions,
	replayKernel,
} from './testing.js';
import type { LoamKernel } from './types.js';

afterEach(disposeAll);

type Answer = {
	error?: { code: string; details?: { notification?: string } };
	data?: unknown;
};

const ASKS = [
	'a call an agent made',
	'a call to a connected app',
	'a call an app made',
	'a call an app made to a connected app',
] as const;
const SECONDS = ['withdraw', 'confirm', 'decline'] as const;
type Ask = (typeof ASKS)[number];
type Second = (typeof SECONDS)[number];

const DIVERGED = { code: 'REPLAY_DIVERGED' };

/** Something a test waits for, and ends. */
function gate() {
	let open = () => {};
	const opened = new Promise<void>((resolve) => {
		open = resolve;
	});
	return { opened, open: () => open() };
}

/** Until the clock, which counts whole milliseconds, has moved on. */
const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

/** A journal that starts something at the moment it is given an entry. */
class Watched extends MemoryJournalSink {
	#watch: { found: (entry: Appended) => boolean; run: () => void } | undefined;
	/** Runs `work` once, as the first entry that `found` finds is appended. */
	at<T>(found: (entry: Appended) => boolean, work: () => Promise<T>): Promise<T> {
		return new Promise((resolve, reject) => {
			this.#watch = { found, run: () => void work().then(resolve, reject) };
		});
	}
	override append(entry: Appended) {
		const watch = this.#watch;
		if (watch?.found(entry)) {
			this.#watch = undefined;
			watch.run();
		}
		return super.append(entry);
	}
}
type Appended = Parameters<MemoryJournalSink['append']>[0];

/** A store that starts something at the moment a table is listed, and can keep the reader waiting. */
class Held extends MemoryAdapter {
	#watch: { table: string; left: number; work: () => Promise<unknown> | undefined } | undefined;
	/** Before the `nth` list of `table` from now is answered. */
	at(table: string, nth: number, work: () => Promise<unknown> | undefined) {
		this.#watch = { table, left: nth, work };
	}
	override async list<T>(...given: Parameters<MemoryAdapter['list']>) {
		const watch = this.#watch;
		if (watch?.table === given[0] && --watch.left === 0) {
			this.#watch = undefined;
			await watch.work();
		}
		return super.list<T>(...given);
	}
}

/** Desk and Pictures, whose confirmed reads each say that they began and wait until `finish`. */
async function workspace(options: SetupOptions = {}) {
	const [began, finished] = [gate(), gate()];
	let runs = 0;
	const reading = async () => {
		runs += 1;
		began.open();
		await finished.opened;
	};
	const journal = new Watched();
	const made = await setup({
		desk: true,
		destructive: ['picture-list'],
		opening: reading,
		answers: {
			'picture-list': async () => {
				await reading();
				return { pictures: 1 };
			},
		},
		...options,
		kernel: { journal, ...options.kernel },
	});
	const { kernel } = made;
	const inbound = createInboundDispatcher({
		agent: kernel.agent,
		commands: () => made.parts.inboundCommands(),
	});
	const outside = async (name: string, args: Record<string, unknown> = {}): Promise<Answer> => {
		const params = { name, arguments: args };
		const answer = await inbound.handle(
			{ jsonrpc: '2.0', id: 1, method: 'tools/call', params },
			'sketcher'
		);
		return (answer as { result: { structuredContent: Answer } }).result.structuredContent;
	};
	const act = (notification: string, answer: 'confirm' | 'decline') =>
		kernel.call('notification-act', { notification, answer });
	const replay = (entries: readonly JournalEntry[], more: Partial<ReplayKernelOptions> = {}) =>
		replayKernel(entries, { deployment: made.deployment, ports: made.ports, ...more });
	const until = (found: (entry: JournalEntry) => boolean) =>
		expect.poll(async () => (await journal.read()).some(found), { interval: 1 }).toBe(true);
	return {
		...made,
		journal,
		outside,
		act,
		replay,
		until,
		began: began.opened,
		finish: finished.open,
		runs: () => runs,
	};
}
type Workspace = Awaited<ReturnType<typeof workspace>>;

const pendingId = (answer: Answer): string => {
	expect(answer.error?.code, JSON.stringify(answer)).toBe('CONFIRMATION_PENDING');
	return answer.error?.details?.notification as string;
};

/** Asks a question, and says how whoever asked it withdraws it. */
async function ask({ kernel, outside }: Workspace, kind: Ask) {
	const input = (notification: string) => ({ notification });
	const name = 'confirmation-withdraw';
	if (kind === 'a call an agent made') {
		const id = pendingId((await kernel.agent.call('desk-drawer', {})) as Answer);
		return { id, withdraw: () => kernel.agent.call(name, input(id)) as Promise<Answer> };
	}
	if (kind === 'a call an app made') {
		const id = pendingId((await kernel.call('desk-peek', {})) as Answer);
		return { id, withdraw: () => kernel.appPort('desk').call(name, input(id)) as Promise<Answer> };
	}
	if (kind === 'a call to a connected app') data(await trust(kernel, true));
	const id = pendingId(
		await outside(kind === 'a call to a connected app' ? 'pictures-picture-list' : 'desk-look')
	);
	return { id, withdraw: () => outside(name, input(id)) };
}

/** The inbox of `kernel`, less when each was answered: a confirm's is the act's in a replay, as for any call. */
async function inboxOf(kernel: LoamKernel) {
	const listed = data<{ notifications: Array<{ confirmation: { answeredAt?: number } }> }>(
		await kernel.call('notification-list', { kind: 'confirmation', body: true })
	);
	return listed.notifications.map(
		({ confirmation: { answeredAt: _at, ...confirmation }, ...row }) => ({
			...row,
			confirmation,
		})
	);
}

const SECOND_COMMANDS = ['notification-act', 'confirmation-withdraw'];
/** The run a confirm of `id` started. */
const runOf = (entries: readonly JournalEntry[], id: string) =>
	entries.find(({ context }) => context?.confirmation === id) as JournalEntry;
/** The person's first confirm of `id`, which started its run. */
const firstOf = (entries: readonly JournalEntry[], id: string) =>
	entries.find(({ traceId }) => traceId === runOf(entries, id).context?.origin) as JournalEntry;
/** The second action on `id`. */
const secondOf = (entries: readonly JournalEntry[], id: string) =>
	entries.find(
		(entry) =>
			SECOND_COMMANDS.includes(entry.command) &&
			entry !== firstOf(entries, id) &&
			(entry.input as { notification?: unknown }).notification === id
	) as JournalEntry;

const renumbered = (entries: readonly JournalEntry[]) =>
	entries.map((entry, index) => ({ ...entry, seq: index + 1 }));

/** Confirms a question, does `second` to it `when` its run is at that point, and lets both end. */
async function twice(
	kind: Ask,
	second: Second,
	when: 'during the run' | 'after the run’s entry',
	code?: string
) {
	const made = await workspace();
	const { transport } = made.pictures;
	const call = transport.callTool.bind(transport);
	// The server refuses its own call with `code`.
	if (code !== undefined)
		transport.callTool = async (...given) => {
			const answer = await call(...given);
			const error = { code, message: 'No', suggestion: 'Ask again' };
			return given[0] === 'picture-list'
				? { structuredContent: { success: false, error }, isError: true }
				: answer;
		};
	const { id, withdraw } = await ask(made, kind);
	const again = () =>
		second === 'withdraw' ? withdraw() : (made.act(id, second) as Promise<Answer>);
	const confirming = made.act(id, 'confirm');
	await made.began;
	let answer: Answer;
	if (when === 'during the run') {
		answer = await again();
		await tick();
		made.finish();
	} else {
		// Begun as the run is journaled: its confirm has yet to settle the question and return.
		const acting = made.journal.at((entry) => entry.context?.confirmation === id, again);
		made.finish();
		answer = await acting;
	}
	expect(data(await confirming)).toEqual({ state: 'confirmed' });
	expect(made.runs()).toBe(1);
	return { ...made, id, answer, entries: await made.journal.read() };
}

/** `second` once its run had stored an outcome, which is not journaled before the app's call that asked, still running. */
async function stored(second: Second = 'withdraw') {
	const paused = gate();
	const made = await workspace({ pause: () => paused.opened });
	const { kernel, act, until, journal } = made;
	const looking = kernel.call('desk-peek', {});
	await until(({ command }) => command === 'desk-drawer');
	const asked = (await journal.read()).find(({ command }) => command === 'desk-drawer');
	const id = pendingId(asked?.result as Answer);
	const confirming = act(id, 'confirm');
	await made.began;
	made.finish();
	await expect
		// Not by a call: a read of the inbox waits for the run's own entry.
		.poll(async () => JSON.stringify(await made.store.list(NOTIFICATION_TABLE)), { interval: 1 })
		.toContain('"confirmed"');
	await tick();
	const answering =
		second === 'withdraw'
			? kernel.appPort('desk').call('confirmation-withdraw', { notification: id })
			: act(id, second);
	// A withdrawal is answered now. An answer marks the question read, and waits for the run's own entry to do so.
	if (second === 'withdraw') await answering;
	await tick();
	paused.open();
	const [answer] = await Promise.all([answering, looking, confirming]);
	return { ...made, id, answer: answer as Answer, entries: await journal.read() };
}

/** Withdrawn as its run ends: the withdrawal reads the question `when`, before or after the outcome is stored. */
async function overlapping(when: 'before' | 'after') {
	const [reading, go] = [gate(), gate()];
	const store = new Held();
	const made = await workspace({ store });
	const { id, withdraw } = await ask(made, 'a call an agent made');
	const confirming = made.act(id, 'confirm');
	await made.began;
	// The withdrawal's first read finds the question, and its second decides on it.
	store.at(NOTIFICATION_TABLE, when === 'before' ? 2 : 1, () => {
		reading.open();
		return go.opened;
	});
	const withdrawing = withdraw();
	await reading.opened;
	await tick();
	made.finish();
	await tick();
	await tick();
	go.open();
	const answer = await withdrawing;
	await confirming;
	return { ...made, id, answer, entries: await made.journal.read() };
}

describe('a question answered or withdrawn while its confirmed call runs, replayed (#5834)', () => {
	const rows = ASKS.flatMap((kind) => SECONDS.map((second) => [kind, second] as const));

	it.each(rows)('of %s: a second action, %s, during the run', async (kind, second) => {
		const { kernel, id, answer, entries, replay, runs } = await twice(
			kind,
			second,
			'during the run'
		);
		expect(answer.data).toEqual(
			second === 'withdraw' ? { state: 'pending', running: true } : { state: 'pending' }
		);
		expect(secondOf(entries, id).seq).toBeLessThan(runOf(entries, id).seq);
		const { report, kernel: kept } = await replay(entries, { keep: true });
		expect(report.diverged).toBe(false);
		// Run again once by the replay, or answered from its record: a connected app is never called.
		expect(runs()).toBe(kind.includes('connected') ? 1 : 2);
		const replayed = await inboxOf(kept as LoamKernel);
		await (kept as LoamKernel).dispose();
		expect(replayed).toHaveLength(1);
		expect(replayed).toEqual(await inboxOf(kernel));
	});

	it.each(rows)(
		'of %s: a second action, %s, between the run and the end of its confirm',
		async (kind, second) => {
			const { id, answer, entries, replay } = await twice(kind, second, 'after the run’s entry');
			expect(answer.data).toEqual({ state: second === 'withdraw' ? 'confirmed' : 'pending' });
			expect(secondOf(entries, id).seq).toBeGreaterThan(runOf(entries, id).seq);
			expect(secondOf(entries, id).seq).toBeLessThan(firstOf(entries, id).seq);
			expect((await replay(entries)).report.diverged).toBe(false);
		}
	);

	it.each(SECONDS)('%s while the app’s call that asked still runs too', async (second) => {
		const paused = gate();
		const made = await workspace({ pause: () => paused.opened });
		const { kernel, act, until } = made;
		const looking = kernel.call('desk-peek', {});
		await until(({ command }) => command === 'desk-drawer');
		const asked = (await made.journal.read()).find(({ command }) => command === 'desk-drawer');
		const id = pendingId(asked?.result as Answer);
		const confirming = act(id, 'confirm');
		await made.began;
		const answer =
			second === 'withdraw'
				? await kernel.appPort('desk').call('confirmation-withdraw', { notification: id })
				: await act(id, second);
		expect(data(answer)).toMatchObject({ state: 'pending' });
		made.finish();
		paused.open();
		await Promise.all([looking, confirming]);
		const entries = await made.journal.read();
		// The replay has not reached the call that asked, so it shows the question to no other call yet.
		const outer = entries.find(({ command }) => command === 'desk-peek') as JournalEntry;
		expect(secondOf(entries, id).seq).toBeLessThan(outer.seq);
		const { report, kernel: kept } = await made.replay(entries, { keep: true });
		expect(report.diverged).toBe(false);
		const replayed = await inboxOf(kept as LoamKernel);
		await (kept as LoamKernel).dispose();
		expect(replayed).toEqual(await inboxOf(kernel));
	});

	it.each(SECONDS)(
		'%s once the run had ended, before the app’s call that asked did',
		async (second) => {
			const { kernel, id, answer, entries, replay } = await stored(second);
			expect(answer.data).toEqual({ state: second === 'withdraw' ? 'confirmed' : 'pending' });
			expect(secondOf(entries, id).seq < runOf(entries, id).seq).toBe(second === 'withdraw');
			const { report, kernel: kept } = await replay(entries, { keep: true });
			expect(report.diverged).toBe(false);
			// Answering an ended question marks it read.
			const replayed = await inboxOf(kept as LoamKernel);
			await (kept as LoamKernel).dispose();
			expect(replayed).toEqual(await inboxOf(kernel));
		}
	);

	it.each([
		['before', { state: 'pending', running: true }],
		['after', { state: 'confirmed' }],
	] as const)('withdrawn as the run ends, read %s its outcome is stored', async (when, given) => {
		const { answer, entries, replay } = await overlapping(when);
		expect(answer.data).toEqual(given);
		expect((await replay(entries)).report.diverged).toBe(false);
	});

	/** Two questions a copilot's turn asked as one group, whose confirmed runs each wait for `goes`. */
	async function grouped(kernelOptions: SetupOptions['kernel'] = {}) {
		const reads = [gate(), gate()] as const;
		const goes = [gate(), gate()] as const;
		let read = 0;
		const input = (page: number) => ({ name: 'pictures-picture-list', input: { page } });
		const made = await workspace({
			kernel: kernelOptions,
			// A group's confirm runs nothing destructive, so the workspace's own rule asks here.
			destructive: [],
			scripts: { two: [{ tools: [input(1), input(2)] }, { text: 'Done.' }] },
			answers: {
				'picture-list': async () => {
					const at = read++;
					reads[at]?.open();
					await goes[at]?.opened;
					return { pictures: at };
				},
			},
		});
		const { kernel } = made;
		data(await trust(kernel, true));
		const rule = { level: 'workspace', instance: 'pictures', mode: 'ask' };
		data(await kernel.call('autonomy-set', { ...rule, command: 'pictures-picture-list' }));
		const { session } = await send(kernel, 'script:two');
		const cards = data<{ confirmations: CopilotConfirmationCardV1[] }>(
			await kernel.call('copilot-session-get', { session, from: 1 })
		).confirmations;
		expect(cards).toHaveLength(2);
		const ids = cards.map((card) => card.id) as [string, string];
		const group = { group: cards[0]?.group as string, confirmations: ids, answer: 'confirm' };
		const together = () => kernel.call('confirmation-group-act', group);
		return { ...made, ids, together, reads, goes, count: () => read };
	}

	it('of a group the person confirmed at once: the first again, in its run and in the next one’s', async () => {
		const { journal, act, replay, ids, together, reads, goes, count } = await grouped();
		const [first, next] = ids;
		const confirming = together();
		await reads[0].opened;
		expect(data(await act(first, 'confirm'))).toEqual({ state: 'pending' });
		goes[0].open();
		await reads[1].opened;
		await tick();
		// The group's confirm runs on, but this question's part of it is over.
		expect(data(await act(first, 'decline'))).toEqual({ state: 'confirmed' });
		expect(data(await act(next, 'decline'))).toEqual({ state: 'pending' });
		goes[1].open();
		data(await confirming);
		expect(count()).toBe(2);
		expect((await replay(await journal.read())).report.diverged).toBe(false);
	});

	it('of a group confirmed at once while the person’s own confirm of its second question runs', async () => {
		const { journal, act, replay, ids, together, reads, goes, count } = await grouped();
		const confirming = together();
		await reads[0].opened;
		const alone = act(ids[1], 'confirm');
		await reads[1].opened;
		goes[0].open();
		// The group stops there: that question is being answered already.
		expect(data<{ results: unknown[] }>(await confirming).results).toMatchObject([
			{ state: 'confirmed' },
			{ state: 'failed', error: { code: 'CONFIRMATION_GROUP_CHANGED' } },
		]);
		goes[1].open();
		expect(data(await alone)).toEqual({ state: 'confirmed' });
		expect(count()).toBe(2);
		expect((await replay(await journal.read())).report.diverged).toBe(false);
	});

	it.each(['runs', 'stands still'] as const)(
		'of a group whose confirm ended before the person confirmed its second question alone, on a clock that %s',
		async (clock) => {
			const now = Date.now();
			const made = await grouped(clock === 'runs' ? {} : { clock: () => now });
			const { kernel, journal, act, replay, ids, together, reads, goes, count } = made;
			const confirming = together();
			await reads[0].opened;
			// Pictures now says that its read destroys something, which a person confirms on its own.
			for (const tool of made.pictures.tools) tool.destructive ||= tool.name === 'picture-list';
			data(await kernel.call('app-instance-refresh', { instance: 'pictures' }));
			goes[0].open();
			expect(data<{ results: unknown[] }>(await confirming).results).toMatchObject([
				{ state: 'confirmed' },
				{ state: 'failed', error: { code: 'CONFIRMATION_GROUP_INDIVIDUAL_REQUIRED' } },
			]);
			goes[1].open();
			await tick();
			expect(data(await act(ids[1], 'confirm'))).toEqual({ state: 'confirmed' });
			expect(count()).toBe(2);
			const entries = await journal.read();
			expect((await replay(entries)).report.diverged).toBe(false);
			// And cut off before the second confirm's own entry.
			const cut = entries.slice(0, entries.indexOf(runOf(entries, ids[1])) + 1);
			expect((await replay(cut)).report.diverged).toBe(false);
		}
	);

	it.each(['withdraw', 'confirm'] as const)(
		'%s after a run whose server answered with the code the kernel refuses a group with',
		async (second) => {
			const code = 'CONFIRMATION_GROUP_INDIVIDUAL_REQUIRED';
			const { entries, replay } = await twice(
				'a call to a connected app',
				second,
				'after the run’s entry',
				code
			);
			expect((await replay(entries)).report.diverged).toBe(false);
		}
	);

	it('withdrawn during a run that read the clock more often than its tape keeps', async () => {
		const { id, entries, replay } = await twice(
			'a call an agent made',
			'withdraw',
			'during the run'
		);
		const cut = structuredClone(entries) as JournalEntry[];
		const run = runOf(cut, id) as { tape?: object };
		run.tape = { ...run.tape, clock: runOf(entries, id).tape?.clock.slice(0, 1), truncated: true };
		expect((await replay(cut)).report.diverged).toBe(false);
	});

	it('reads a journal that ends, or whose page closed, after the run and before its confirm', async () => {
		const { id, entries, replay } = await twice(
			'a call an agent made',
			'confirm',
			'during the run'
		);
		const end = entries.indexOf(runOf(entries, id)) + 1;
		expect(firstOf(entries, id).seq).toBeGreaterThan(end);
		expect((await replay(entries.slice(0, end))).report.diverged).toBe(false);
	});

	it('answers on the next page what it did live, the confirm’s own page having closed', async () => {
		const first = await workspace();
		const { id } = await ask(first, 'a call an agent made');
		first.finish();
		data(await first.act(id, 'confirm'));
		// The page closed before its confirm was journaled: the next one has the store and what the run left there.
		const entries = await first.journal.read();
		const closed = entries.slice(0, entries.indexOf(runOf(entries, id)) + 1);
		const next = await workspace({ store: first.store });
		next.finish();
		expect(data(await next.act(id, 'confirm'))).toEqual({ state: 'confirmed' });
		const both = renumbered([...closed, ...(await next.journal.read())]);
		expect((await next.replay(both)).report.diverged).toBe(false);
	});
});

describe('a second action that is not the live one still stops the replay (#5834)', () => {
	/** The journal with its second action's entry changed. */
	const changed = (
		entries: readonly JournalEntry[],
		id: string,
		change: (entry: JournalEntry) => void
	) => {
		const copy = structuredClone(entries) as JournalEntry[];
		change(secondOf(copy, id));
		return copy;
	};
	const answering = (given: unknown) => (entry: JournalEntry) => {
		(entry as { result: CommandResult }).result = {
			...entry.result,
			data: given,
		} as CommandResult;
	};

	it.each([
		['confirm', { state: 'confirmed' }],
		['confirm', { state: 'pending', reason: 'access' }],
		['decline', { state: 'declined' }],
		['withdraw', { state: 'withdrawn' }],
		['withdraw', { state: 'confirmed' }],
		['withdraw', { state: 'pending' }],
	] as const)('an answer to %s during the run changed to %o', async (second, given) => {
		const { id, entries, replay } = await twice('a call an app made', second, 'during the run');
		await expect(replay(changed(entries, id, answering(given)))).rejects.toMatchObject({
			...DIVERGED,
			details: { firstDifference: { seq: secondOf(entries, id).seq } },
		});
	});

	it('an answer to confirm between the run and the end of its confirm, changed to its end’s', async () => {
		const kind = 'a call to a connected app';
		const { id, entries, replay } = await twice(kind, 'confirm', 'after the run’s entry');
		const over = changed(entries, id, answering({ state: 'confirmed' }));
		await expect(replay(over)).rejects.toMatchObject({
			...DIVERGED,
			details: { firstDifference: { seq: secondOf(entries, id).seq } },
		});
	});

	it('an answer to withdraw once the run had ended, changed to one given while it ran', async () => {
		const { id, entries, replay } = await stored();
		const running = changed(entries, id, answering({ state: 'pending', running: true }));
		await expect(replay(running)).rejects.toMatchObject({
			...DIVERGED,
			details: { firstDifference: { seq: secondOf(entries, id).seq } },
		});
	});

	it('an answer to withdraw as the run ended, changed to neither of the two it could be', async () => {
		const { id, entries, replay } = await overlapping('before');
		const ended = changed(entries, id, answering({ state: 'withdrawn' }));
		await expect(replay(ended)).rejects.toMatchObject(DIVERGED);
	});

	it('an answer given once the confirm was over, changed to one given while it ran', async () => {
		const made = await workspace();
		const { id } = await ask(made, 'a call an agent made');
		made.finish();
		data(await made.act(id, 'confirm'));
		expect(data(await made.act(id, 'confirm'))).toEqual({ state: 'confirmed' });
		const entries = await made.journal.read();
		expect((await made.replay(entries)).report.diverged).toBe(false);
		const claimed = changed(entries, id, answering({ state: 'pending' }));
		await expect(made.replay(claimed)).rejects.toMatchObject(DIVERGED);
	});

	it('an answer to withdraw begun after the settle began, changed, on a clock that stands still', async () => {
		const store = new Held();
		const now = Date.now();
		const made = await workspace({ store, kernel: { clock: () => now } });
		const { id, withdraw } = await ask(made, 'a call an agent made');
		const confirming = made.act(id, 'confirm');
		await made.began;
		let withdrawing: Promise<Answer> | undefined;
		// As the settle reads the question, once the run is journaled.
		const settling = made.journal.at(
			(entry) => entry.context?.confirmation === id,
			async () =>
				store.at(NOTIFICATION_TABLE, 1, () => {
					withdrawing = withdraw();
					return undefined;
				})
		);
		made.finish();
		await Promise.all([settling, confirming]);
		expect((await withdrawing)?.data).toEqual({ state: 'confirmed' });
		const entries = await made.journal.read();
		expect((await made.replay(entries)).report.diverged).toBe(false);
		const running = changed(entries, id, answering({ state: 'pending', running: true }));
		await expect(made.replay(running)).rejects.toMatchObject(DIVERGED);
	});

	it.each(SECONDS)('%s answered as if a confirm ran, before any began', async (second) => {
		const { id, entries, replay } = await twice('a call an agent made', second, 'during the run');
		const early = changed(entries, id, (entry) => {
			const minute = 60_000;
			(entry as { timestamp: string }).timestamp = new Date(
				Date.parse(entry.timestamp) - minute
			).toISOString();
			(entry as { tape: unknown }).tape = {
				...entry.tape,
				clock: entry.tape?.clock.map((at) => at - minute),
			};
		});
		await expect(replay(early)).rejects.toMatchObject(DIVERGED);
	});

	it.each(['gone', 'another, later one'] as const)(
		'an answer given once the confirm was over, whose confirm is %s',
		async (confirm) => {
			const made = await workspace();
			const { id } = await ask(made, 'a call an agent made');
			made.finish();
			data(await made.act(id, 'confirm'));
			await made.act(id, 'decline');
			await made.act(id, 'confirm');
			const entries = structuredClone(await made.journal.read()) as JournalEntry[];
			const run = runOf(entries, id);
			const first = firstOf(entries, id);
			// Every answer but the one the run is said to come from now says that a confirm still ran.
			const last = entries.at(-1) as JournalEntry;
			(run.context as { origin?: unknown }).origin = (confirm === 'gone' ? first : last).traceId;
			for (const entry of entries)
				if (entry.command === 'notification-act' && (confirm === 'gone' || entry !== last))
					answering({ state: 'pending' })(entry);
			const kept = confirm === 'gone' ? entries.filter((entry) => entry !== first) : entries;
			await expect(made.replay(renumbered(kept))).rejects.toMatchObject(DIVERGED);
		}
	);

	it.each(SECONDS)('%s of a question nobody asked', async (second) => {
		const { id, entries, replay } = await twice('a call an app made', second, 'during the run');
		const other = changed(entries, id, (entry) => {
			(entry.input as { notification: string }).notification = 'ntf_0000000000000000';
		});
		await expect(replay(other)).rejects.toMatchObject(DIVERGED);
	});

	it('a withdrawal in the name of one that did not ask', async () => {
		const made = await workspace();
		const { id } = await ask(made, 'a call an app made');
		const confirming = made.act(id, 'confirm');
		await made.began;
		const refused = await made.outside('confirmation-withdraw', { notification: id });
		expect(refused.error?.code).toBe('NOTIFICATION_NOT_FOUND');
		made.finish();
		await confirming;
		const entries = await made.journal.read();
		expect((await made.replay(entries)).report.diverged).toBe(false);
		// The same journal, saying that it was let through.
		const allowed = changed(entries, id, (entry) => {
			const { error: _error, ...result } = entry.result;
			(entry as { result: unknown }).result = {
				...result,
				success: true,
				data: { state: 'pending', running: true },
			};
		});
		await expect(made.replay(allowed)).rejects.toMatchObject({
			...DIVERGED,
			details: { firstDifference: { command: 'confirmation-withdraw' } },
		});
	});

	it('an answer in the name of an agent', async () => {
		const { id, entries, replay } = await twice('a call an app made', 'confirm', 'during the run');
		const agents = changed(entries, id, (entry) => {
			(entry as { actor: unknown }).actor = { kind: 'agent', id: 'sketcher' };
		});
		await expect(replay(agents)).rejects.toMatchObject({
			...DIVERGED,
			details: { firstDifference: { seq: secondOf(entries, id).seq } },
		});
	});

	it.each(SECONDS)('%s whose confirmed run the journal lacks', async (second) => {
		const { id, entries, replay } = await twice('a call an app made', second, 'during the run');
		const run = runOf(entries, id);
		const first = firstOf(entries, id);
		const missing = entries.filter(
			(entry) => entry !== run && entry !== first && entry.command !== 'prompt-settle'
		);
		expect(missing).toHaveLength(entries.length - 3);
		await expect(replay(renumbered(missing))).rejects.toMatchObject({
			...DIVERGED,
			details: { firstDifference: { command: secondOf(entries, id).command } },
		});
	});

	it('one whose run names a confirm of another question', async () => {
		const { id, entries, replay } = await twice('a call an app made', 'confirm', 'during the run');
		const copy = structuredClone(entries) as JournalEntry[];
		(firstOf(copy, id).input as { notification: string }).notification = 'ntf_0000000000000000';
		await expect(replay(copy)).rejects.toMatchObject({
			...DIVERGED,
			details: { firstDifference: { seq: secondOf(entries, id).seq } },
		});
	});
});

describe('four more overlaps while a confirmed call runs or notices are read (#6038)', () => {
	/** Two questions a copilot's turn asked as one group, whose confirmed runs each wait for `goes`. */
	async function grouped(options: SetupOptions = {}) {
		const reads = [gate(), gate()] as const;
		const goes = [gate(), gate()] as const;
		let read = 0;
		const input = (page: number) => ({ name: 'pictures-picture-list', input: { page } });
		const made = await workspace({
			destructive: [],
			scripts: { two: [{ tools: [input(1), input(2)] }, { text: 'Done.' }] },
			answers: {
				'picture-list': async () => {
					const at = read++;
					reads[at]?.open();
					await goes[at]?.opened;
					return { pictures: at };
				},
			},
			...options,
		});
		const { kernel } = made;
		data(await trust(kernel, true));
		const rule = { level: 'workspace', instance: 'pictures', mode: 'ask' };
		data(await kernel.call('autonomy-set', { ...rule, command: 'pictures-picture-list' }));
		const { session } = await send(kernel, 'script:two');
		const cards = data<{ confirmations: CopilotConfirmationCardV1[] }>(
			await kernel.call('copilot-session-get', { session, from: 1 })
		).confirmations;
		expect(cards).toHaveLength(2);
		const ids = cards.map((card) => card.id) as [string, string];
		const group = { group: cards[0]?.group as string, confirmations: ids, answer: 'confirm' };
		const together = () => kernel.call('confirmation-group-act', group);
		return { ...made, ids, together, reads, goes, count: () => read };
	}

	// ── Case 1: confirmation-list while a confirmed call runs ──

	it('case 1: an app lists its questions while one confirmed call runs and another still waits', async () => {
		const made = await workspace();
		const { kernel, journal, act, replay, runs } = made;
		const id = pendingId((await kernel.call('desk-peek', {})) as Answer);
		// A second question owned by Desk, in a project scope, that is NOT confirmed.
		const project = data<{ id: string }>(
			await kernel.call('project-create', { name: 'Studio' })
		).id;
		data(await kernel.call('scope-set', { project }));
		const waitingId = pendingId((await kernel.call('desk-peek', {})) as Answer);
		data(await kernel.call('scope-set', { project: null }));

		const confirming = act(id, 'confirm');
		await made.began;
		const during = data<{ confirmations: Array<{ notification: string }> }>(
			await kernel.appPort('desk').call('confirmation-list', {})
		);
		expect(during.confirmations.map((c) => c.notification)).toEqual([waitingId]);
		await tick();
		made.finish();
		expect(data(await confirming)).toEqual({ state: 'confirmed' });
		expect(runs()).toBe(1);

		const entries = await journal.read();
		const { report } = await replay(entries);
		expect(report.diverged).toBe(false);
		expect(runs()).toBe(2);
	});

	it('case 1: confirmation-list right before a confirm claims still includes the question', async () => {
		const made = await workspace();
		const { kernel, journal, act, replay } = made;
		const id = pendingId((await kernel.call('desk-peek', {})) as Answer);
		const before = data<{ confirmations: Array<{ notification: string }> }>(
			await kernel.appPort('desk').call('confirmation-list', {})
		);
		expect(before.confirmations.map((c) => c.notification)).toEqual([id]);
		const confirming = act(id, 'confirm');
		await made.began;
		made.finish();
		expect(data(await confirming)).toEqual({ state: 'confirmed' });
		expect((await replay(await journal.read())).report.diverged).toBe(false);
	});

	it('case 1 tamper: omits a question before its confirm began, or includes a running one, or omits an unclaimed one', async () => {
		const made = await workspace();
		const { kernel, journal, act, replay } = made;
		const id = pendingId((await kernel.call('desk-peek', {})) as Answer);
		const project = data<{ id: string }>(
			await kernel.call('project-create', { name: 'Studio' })
		).id;
		data(await kernel.call('scope-set', { project }));
		const waitingId = pendingId((await kernel.call('desk-peek', {})) as Answer);
		data(await kernel.call('scope-set', { project: null }));

		await kernel.appPort('desk').call('confirmation-list', {});
		await tick();
		const confirming = act(id, 'confirm');
		await made.began;
		await kernel.appPort('desk').call('confirmation-list', {});
		await tick();
		made.finish();
		await confirming;
		const entries = await journal.read();
		const lists = entries.filter((e) => e.command === 'confirmation-list');
		expect(lists).toHaveLength(2);

		// 1. Tamper the pre-confirm list to omit `id`.
		const omitEarly = structuredClone(entries) as JournalEntry[];
		const earlyEntry = omitEarly.find((e) => e.seq === lists[0]?.seq) as JournalEntry;
		(
			earlyEntry.result as { data: { confirmations: Array<{ notification: string }> } }
		).data.confirmations = (
			earlyEntry.result as { data: { confirmations: Array<{ notification: string }> } }
		).data.confirmations.filter((c) => c.notification !== id);
		await expect(replay(omitEarly)).rejects.toMatchObject({
			...DIVERGED,
			details: { firstDifference: { seq: lists[0]?.seq } },
		});

		// 2. Tamper the during-run list to omit the unclaimed `waitingId`.
		const omitWaiting = structuredClone(entries) as JournalEntry[];
		const duringEntry = omitWaiting.find((e) => e.seq === lists[1]?.seq) as JournalEntry;
		(duringEntry.result as { data: { confirmations: unknown[] } }).data.confirmations = [];
		await expect(replay(omitWaiting)).rejects.toMatchObject({
			...DIVERGED,
			details: { firstDifference: { seq: lists[1]?.seq } },
		});

		// 3. Tamper the during-run list to include the running `id`.
		const includeRunning = structuredClone(entries) as JournalEntry[];
		const duringInclude = includeRunning.find((e) => e.seq === lists[1]?.seq) as JournalEntry;
		const earlyList = lists[0] as JournalEntry;
		const earlyItems = (
			earlyList.result as { data: { confirmations: Array<{ notification: string }> } }
		).data.confirmations;
		(duringInclude.result as { data: { confirmations: unknown[] } }).data.confirmations =
			structuredClone(earlyItems);
		await expect(replay(includeRunning)).rejects.toMatchObject({
			...DIVERGED,
			details: { firstDifference: { seq: lists[1]?.seq } },
		});
		void waitingId;
	});

	// ── Case 2: two notification-read calls overlap ──

	it('case 2: overlapping notification-read({ all: true }) and notification-read({ notification }) where { read: 0 } journals first', async () => {
		const store = new Held();
		const made = await workspace({ store });
		const { kernel, journal, replay } = made;
		const id1 = pendingId((await kernel.agent.call('desk-drawer', {})) as Answer);
		pendingId((await kernel.call('desk-peek', {})) as Answer);

		const origUpdate = store.update.bind(store);
		let step = 0;
		let read2: Promise<CommandResult> | undefined;
		store.update = async (...args) => {
			if (args[0] === NOTIFICATION_TABLE && step++ === 0) {
				const res = await origUpdate(...args);
				read2 = kernel.call('notification-read', { notification: id1 });
				await tick();
				return res;
			}
			return origUpdate(...args);
		};
		const read1 = kernel.call('notification-read', { all: true });
		const r1 = await read1;
		const r2 = await (read2 as Promise<CommandResult>);
		expect(data(r1)).toEqual({ read: 2 });
		expect(data(r2)).toEqual({ read: 0 });

		const entries = await journal.read();
		const reads = entries.filter((e) => e.command === 'notification-read');
		expect(reads.map((e) => e.result.data)).toEqual([{ read: 0 }, { read: 2 }]);

		const { report, kernel: kept } = await replay(entries, { keep: true });
		expect(report.diverged).toBe(false);
		const liveList = data(await kernel.call('notification-list', { kind: 'confirmation' }));
		const replayList = data(
			await (kept as LoamKernel).call('notification-list', { kind: 'confirmation' })
		);
		await (kept as LoamKernel).dispose();
		expect(replayList).toEqual(liveList);
	});

	it('case 2: overlapping notification-read({ all: true }) and notification-read({ notification }) split two notices', async () => {
		const store = new Held();
		const made = await workspace({ store });
		const { kernel, journal, replay } = made;
		pendingId((await kernel.agent.call('desk-drawer', {})) as Answer);
		pendingId((await kernel.call('desk-peek', {})) as Answer);
		const listed = data<{ notifications: Array<{ id: string }> }>(
			await kernel.call('notification-list', { kind: 'confirmation' })
		);
		expect(listed.notifications).toHaveLength(2);

		const origUpdate = store.update.bind(store);
		let once = true;
		let read2: Promise<CommandResult> | undefined;
		store.update = async (...args) => {
			if (once && args[0] === NOTIFICATION_TABLE) {
				once = false;
				const markedId = args[1] as string;
				const otherId = listed.notifications.find((n) => n.id !== markedId)?.id as string;
				read2 = kernel.call('notification-read', { notification: otherId });
				await tick();
			}
			return origUpdate(...args);
		};
		const read1 = kernel.call('notification-read', { all: true });
		const r1 = await read1;
		const r2 = await (read2 as Promise<CommandResult>);
		expect(data(r1)).toEqual({ read: 1 });
		expect(data(r2)).toEqual({ read: 1 });

		const entries = await journal.read();
		const { report, kernel: kept } = await replay(entries, { keep: true });
		expect(report.diverged).toBe(false);
		const liveList = data(await kernel.call('notification-list', { kind: 'confirmation' }));
		const replayList = data(
			await (kept as LoamKernel).call('notification-list', { kind: 'confirmation' })
		);
		await (kept as LoamKernel).dispose();
		expect(replayList).toEqual(liveList);
	});

	it('case 2: overlapping notification-read where later writer journals after its last clock reading', async () => {
		const made = await workspace();
		const { kernel, journal, replay } = made;
		const id = pendingId((await kernel.agent.call('desk-drawer', {})) as Answer);
		// Build a realistic delayed-journal overlap: read1 ({ all: true }, read: 1) began at t0, read its clock at t0,
		// and waited 50ms to journal (seq+1), while read2 ({ notification: id }, read: 0) ran at t0+2ms and journaled first.
		expect(data(await kernel.call('notification-read', { all: true }))).toEqual({ read: 1 });
		expect(data(await kernel.call('notification-read', { notification: id }))).toEqual({ read: 0 });
		const entries = structuredClone(await journal.read()) as JournalEntry[];
		const reads = entries.filter((e) => e.command === 'notification-read');
		const first = reads[0] as JournalEntry;
		const second = reads[1] as JournalEntry;
		const t0 = Date.parse(first.timestamp);
		(first as { durationMs: number }).durationMs = 50;
		(first as { tape: { clock: number[] } }).tape.clock = [t0, t0, t0];
		(second as { timestamp: string }).timestamp = new Date(t0 + 2).toISOString();
		(second as { durationMs: number }).durationMs = 0;
		(second as { tape: { clock: number[] } }).tape.clock = [t0 + 2, t0 + 2, t0 + 2, t0 + 2];
		const reordered = renumbered([
			...entries.filter((e) => e !== first && e !== second),
			second,
			first,
		]);
		expect((await replay(reordered)).report.diverged).toBe(false);

		// Tamper: once the writer's duration no longer spans the earlier entry, replay must refuse it.
		const nonOverlapping = structuredClone(reordered) as JournalEntry[];
		const late = nonOverlapping.at(-1) as JournalEntry;
		(late as { durationMs: number }).durationMs = 0;
		await expect(replay(nonOverlapping)).rejects.toMatchObject({
			...DIVERGED,
			details: { firstDifference: { seq: nonOverlapping.at(-2)?.seq } },
		});
	});

	it('case 2: notification-read overlapping a post-run notification-act or prompt-settle replays cleanly and rejects non-overlap', async () => {
		const made = await workspace();
		const { kernel, journal, act, replay } = made;
		const id = pendingId((await kernel.agent.call('desk-drawer', {})) as Answer);
		const confirming = act(id, 'confirm');
		await made.began;
		made.finish();
		expect(data(await confirming)).toEqual({ state: 'confirmed' });
		const baseEntries = await journal.read();
		const settle = baseEntries.find((e) => e.command === 'prompt-settle') as JournalEntry;
		const run = runOf(baseEntries, id);
		const confirmAct = firstOf(baseEntries, id);
		// Record a real notification-read on a second workspace to obtain a genuine entry shape, then test
		// prompt-settle journaling 1ms ahead of an overlapping notification-read({ notification: id }, read: 1).
		const made2 = await workspace();
		const id2 = pendingId((await made2.kernel.agent.call('desk-drawer', {})) as Answer);
		expect(data(await made2.kernel.call('notification-read', { notification: id2 }))).toEqual({
			read: 1,
		});
		const templateRead = (await made2.journal.read()).find(
			(e) => e.command === 'notification-read'
		) as JournalEntry;
		const settleAt = Date.parse(settle.timestamp);
		const confirmTrace = confirmAct.traceId as string;
		const readTrace = `${confirmTrace.slice(0, confirmTrace.lastIndexOf('-'))}-99`;
		const templateTape = templateRead.tape as NonNullable<JournalEntry['tape']>;
		const readEntry: JournalEntry = {
			...structuredClone(templateRead),
			traceId: readTrace,
			timestamp: new Date(settleAt - 2).toISOString(),
			durationMs: 10,
			input: { notification: id },
			tape: {
				...templateTape,
				clock: [settleAt - 2, settleAt - 2, settleAt - 2, settleAt - 2],
			},
			result: {
				success: true,
				data: { read: 1 },
				metadata: {
					executionTimeMs: 10,
					traceId: readTrace,
				},
			},
		};
		const withOverlap = renumbered([
			...baseEntries.filter((e) => e.seq <= settle.seq),
			readEntry,
			...baseEntries.filter((e) => e.seq > settle.seq),
		]);
		expect(run.seq).toBeLessThan(settle.seq);
		expect((await replay(withOverlap)).report.diverged).toBe(false);

		// Tamper: if notification-read began AFTER prompt-settle finished, claiming { read: 1 } must diverge.
		const afterSettle = structuredClone(withOverlap) as JournalEntry[];
		const lateRead = afterSettle.find((e) => e.command === 'notification-read') as JournalEntry;
		(lateRead as { timestamp: string }).timestamp = new Date(settleAt + 50).toISOString();
		(lateRead as { tape: { clock: number[] } }).tape.clock = [
			settleAt + 50,
			settleAt + 50,
			settleAt + 50,
			settleAt + 50,
		];
		await expect(replay(afterSettle)).rejects.toMatchObject({
			...DIVERGED,
			details: { firstDifference: { seq: lateRead.seq } },
		});
	});

	it('case 2: overlapping bulk reads match individual readAt timestamps across differently ordered stores', async () => {
		class ReversedHeld extends Held {
			override async list<T>(...given: Parameters<MemoryAdapter['list']>) {
				const res = await super.list<T>(...given);
				res.data.reverse();
				return res;
			}
		}
		const store = new ReversedHeld();
		const made = await workspace({ store });
		const { kernel, journal, replay } = made;
		// Push 4 notices across two sources (`shell` and `desk`) so reversed live order differs from MemoryAdapter order.
		data(await kernel.call('notification-push', { title: 'One', tone: 'info' }));
		pendingId((await kernel.call('desk-peek', {})) as Answer);
		data(await kernel.call('notification-push', { title: 'Two', tone: 'info' }));
		data(await kernel.call('notification-push', { title: 'Three', tone: 'info' }));
		const before = data<{ notifications: Array<{ id: string; source: string }> }>(
			await kernel.call('notification-list', {})
		).notifications;
		expect(before).toHaveLength(4);

		const origUpdate = store.update.bind(store);
		let updates = 0;
		let read2: Promise<CommandResult> | undefined;
		store.update = async (...args) => {
			if (args[0] === NOTIFICATION_TABLE) {
				updates++;
				if (updates === 1) {
					await tick();
					read2 = kernel.call('notification-read', { all: true, source: 'shell' });
					await tick();
				}
			}
			return origUpdate(...args);
		};
		const r1 = await kernel.call('notification-read', { all: true });
		const r2 = await (read2 as Promise<CommandResult>);
		expect(data<{ read: number }>(r1).read + data<{ read: number }>(r2).read).toBe(4);
		expect(data<{ read: number }>(r2).read).toBeGreaterThan(0);
		data(await kernel.agent.call('notification-list', {}));

		const entries = await journal.read();
		// Replay uses default insertion-ordered MemoryAdapter, yet individual readAt timestamps must match.
		expect((await replay(entries)).report.diverged).toBe(false);

		// Tamper: forging a readAt onto a notice from a source that read2 could not mark must still diverge.
		const tampered = structuredClone(entries) as JournalEntry[];
		const listEntry = tampered.findLast((e) => e.command === 'notification-list') as JournalEntry;
		const rows = (
			listEntry.result as {
				data: { notifications: Array<{ id: string; source: string; readAt?: number }> };
			}
		).data.notifications;
		const deskRow = rows.find((r) => r.source === 'desk');
		expect(deskRow).toBeDefined();
		if (deskRow) deskRow.readAt = (deskRow.readAt ?? 0) + 9999;
		await expect(replay(tampered)).rejects.toMatchObject({
			...DIVERGED,
			details: { firstDifference: { seq: listEntry.seq } },
		});
	});

	it('case 2: overlapping notification-read calls replay cleanly on a principal-gated kernel', async () => {
		const hosted: Pick<ReplayKernelOptions, 'gate' | 'identity'> = {
			gate: 'principal',
			identity: {
				mode: 'provider',
				organization: 'acme',
				path: 'api/auth',
				methods: ['passkey'],
			},
		};
		const store = new Held();
		const made = await workspace({ store, kernel: { ...hosted, host: 'hosted' } });
		const { kernel, parts, journal, replay } = made;
		await kernel.call('shell-info-get');
		const as = async (name: string, input: unknown = {}) => {
			const principal = parts.admitPrincipal?.({
				actor: { kind: 'human', id: 'olu' },
				person: 'olu',
				role: 'owner',
				digest: 'd',
			});
			if (!principal || !parts.callAs) throw new Error('missing principal gate');
			try {
				return (await parts.callAs(principal, name, input, { workspace: 'personal' })) as Answer;
			} finally {
				parts.retirePrincipal?.(principal);
			}
		};
		const p1 = await as('notification-push', { title: 'Hosted one', tone: 'info' });
		const id1 = (p1.data as { notification: { id: string } }).notification.id;
		await as('notification-push', { title: 'Hosted two', tone: 'info' });
		const origUpdate = store.update.bind(store);
		let step = 0;
		let read2: Promise<Answer> | undefined;
		store.update = async (...args) => {
			if (args[0] === NOTIFICATION_TABLE && step++ === 0) {
				const res = await origUpdate(...args);
				read2 = as('notification-read', { notification: id1 });
				await tick();
				return res;
			}
			return origUpdate(...args);
		};
		const r1 = await as('notification-read', { all: true });
		const r2 = await (read2 as Promise<Answer>);
		expect(r1.data).toEqual({ read: 2 });
		expect(r2.data).toEqual({ read: 0 });

		const entries = await journal.read();
		const reads = entries.filter((e) => e.command === 'notification-read');
		expect(reads.map((e) => e.result.data)).toEqual([{ read: 0 }, { read: 2 }]);
		const members = new Map([['olu', 'owner' as const]]);
		const { report } = await replay(entries, {
			...hosted,
			membership: { mode: 'provider', members, digest: 'd' },
		});
		expect(report.diverged).toBe(false);
	});

	it('case 2: agent notification-read overlapping a connected app’s prompt-settle replays cleanly', async () => {
		const made = await workspace();
		const { kernel, journal, act, outside, replay } = made;
		data(await trust(kernel, true));
		data(
			await kernel.call('autonomy-set', {
				level: 'workspace',
				mode: 'act',
			})
		);
		const id = pendingId(await outside('pictures-picture-list'));
		const confirming = act(id, 'confirm');
		await made.began;
		made.finish();
		expect(data(await confirming)).toEqual({ state: 'confirmed' });
		const baseEntries = await journal.read();
		const settle = baseEntries.find((e) => e.command === 'prompt-settle') as JournalEntry;
		const confirmAct = firstOf(baseEntries, id);
		// Record a genuine agent notification-read entry shape from a second workspace.
		const made2 = await workspace();
		data(await trust(made2.kernel, true));
		data(
			await made2.kernel.call('autonomy-set', {
				level: 'workspace',
				mode: 'act',
			})
		);
		const id2 = pendingId(await made2.outside('pictures-picture-list'));
		const c2 = made2.act(id2, 'confirm');
		await made2.began;
		made2.finish();
		await c2;
		expect(data(await made2.kernel.agent.call('notification-read', { notification: id2 }))).toEqual(
			{ read: 0 }
		);
		const templateAgentRead = (await made2.journal.read()).find(
			(e) => e.command === 'notification-read'
		) as JournalEntry;
		const settleAt = Date.parse(settle.timestamp);
		const confirmTrace = confirmAct.traceId as string;
		const readTrace = `${confirmTrace.slice(0, confirmTrace.lastIndexOf('-'))}-98`;
		const templateTape = templateAgentRead.tape as NonNullable<JournalEntry['tape']>;
		const agentReadEntry: JournalEntry = {
			...structuredClone(templateAgentRead),
			traceId: readTrace,
			timestamp: new Date(settleAt - 2).toISOString(),
			durationMs: 10,
			input: { notification: id },
			tape: {
				...templateTape,
				clock: [settleAt - 2, settleAt - 2, settleAt - 2, settleAt - 2],
			},
			result: {
				success: true,
				data: { read: 1 },
				metadata: {
					...templateAgentRead.result.metadata,
					executionTimeMs: 10,
					traceId: readTrace,
				},
			},
		};
		const withOverlap = renumbered([
			...baseEntries.filter((e) => e.seq <= settle.seq),
			agentReadEntry,
			...baseEntries.filter((e) => e.seq > settle.seq),
		]);
		expect((await replay(withOverlap)).report.diverged).toBe(false);

		// Security tamper: on a declined `prompt-settle` (which live writes atomically with `readAt`),
		// an overlapping agent `notification-read` forged to `{ read: 1 }` must still diverge.
		const made3 = await workspace();
		data(await trust(made3.kernel, true));
		data(
			await made3.kernel.call('autonomy-set', {
				level: 'workspace',
				mode: 'act',
			})
		);
		const id3 = pendingId(await made3.outside('pictures-picture-list'));
		data(await trust(made3.kernel, false));
		expect(data(await made3.act(id3, 'confirm'))).toEqual({ state: 'declined', reason: 'access' });
		const declinedEntries = await made3.journal.read();
		const declinedSettle = declinedEntries.find(
			(e) => e.command === 'prompt-settle'
		) as JournalEntry;
		const declinedAct = declinedEntries.find(
			(e) => e.command === 'notification-act'
		) as JournalEntry;
		const declinedAt = Date.parse(declinedSettle.timestamp);
		const declinedTrace = declinedAct.traceId as string;
		const forgedTrace = `${declinedTrace.slice(0, declinedTrace.lastIndexOf('-'))}-97`;
		const forgedRead: JournalEntry = {
			...structuredClone(templateAgentRead),
			traceId: forgedTrace,
			timestamp: new Date(declinedAt - 2).toISOString(),
			durationMs: 10,
			input: { notification: id3 },
			tape: {
				...templateTape,
				clock: [declinedAt - 2, declinedAt - 2, declinedAt - 2, declinedAt - 2],
			},
			result: {
				success: true,
				data: { read: 1 },
				metadata: {
					...templateAgentRead.result.metadata,
					executionTimeMs: 10,
					traceId: forgedTrace,
				},
			},
		};
		const tamperedDeclined = renumbered([
			...declinedEntries.filter((e) => e.seq <= declinedSettle.seq),
			forgedRead,
			...declinedEntries.filter((e) => e.seq > declinedSettle.seq),
		]);
		await expect(made3.replay(tamperedDeclined)).rejects.toMatchObject({
			...DIVERGED,
			details: { firstDifference: { seq: declinedSettle.seq + 1 } },
		});
	});

	it('case 2 tamper: changed read count with no overlap, or non-overlapping swap, or excess deficit still stops replay', async () => {
		const made = await workspace();
		const { kernel, journal, replay } = made;
		const id = pendingId((await kernel.agent.call('desk-drawer', {})) as Answer);
		expect(data(await kernel.call('notification-read', { notification: id }))).toEqual({ read: 1 });
		await tick();
		expect(data(await kernel.call('notification-read', { notification: id }))).toEqual({ read: 0 });
		const entries = await journal.read();
		expect((await replay(entries)).report.diverged).toBe(false);

		// 1. Swap { read: 1 } and { read: 0 } on non-overlapping calls.
		const swapped = structuredClone(entries) as JournalEntry[];
		const reads = swapped.filter((e) => e.command === 'notification-read');
		((reads[0] as JournalEntry).result as { data: unknown }).data = { read: 0 };
		((reads[1] as JournalEntry).result as { data: unknown }).data = { read: 1 };
		await expect(replay(swapped)).rejects.toMatchObject({
			...DIVERGED,
			details: { firstDifference: { seq: reads[0]?.seq } },
		});

		// 2. Both tampered to { read: 0 }.
		const bothZero = structuredClone(entries) as JournalEntry[];
		for (const e of bothZero.filter((e) => e.command === 'notification-read'))
			(e.result as { data: unknown }).data = { read: 0 };
		await expect(replay(bothZero)).rejects.toMatchObject(DIVERGED);
	});

	// ── Case 3: app switched off while its confirmed call runs ──

	it('case 3: native app switched off while an agent’s or app’s confirmed call runs', async () => {
		for (const kind of ['a call an agent made', 'a call an app made'] as const) {
			const made = await workspace();
			const { kernel, journal, act, replay, runs } = made;
			const { id } = await ask(made, kind);
			const confirming = act(id, 'confirm');
			await made.began;
			data(await kernel.call('workspace-app-set', { instance: 'desk', enabled: false }));
			await tick();
			made.finish();
			expect(data(await confirming)).toEqual({ state: 'confirmed' });
			expect(runs()).toBe(1);

			const entries = await journal.read();
			const { report, kernel: kept } = await replay(entries, { keep: true });
			expect(report.diverged).toBe(false);
			expect(runs()).toBe(2);
			// After replay, desk stays disabled and cannot act.
			const after = await (kept as LoamKernel).call('desk-asked', {});
			await (kept as LoamKernel).dispose();
			expect(after.error?.code).toBe('APP_DISABLED');
		}
	});

	it('case 3: native app switched off while a palette slot confirmed call runs', async () => {
		const made = await workspace();
		const { kernel, journal, replay, runs } = made;
		const running = kernel.call('desk-drawer', {});
		let overlayId: string | undefined;
		await expect
			.poll(
				async () => {
					const overlays = data<{ overlays: Array<{ overlayId: string; kind: string }> }>(
						await kernel.call('overlay-list', {})
					).overlays;
					overlayId = overlays.find((o) => o.kind === 'prompt')?.overlayId;
					return overlayId;
				},
				{ interval: 1 }
			)
			.toBeDefined();
		data(
			await kernel.call('overlay-dismiss', { overlayId: overlayId as string, result: 'confirm' })
		);
		await made.began;
		data(await kernel.call('workspace-app-set', { instance: 'desk', enabled: false }));
		await tick();
		made.finish();
		expect(data(await running)).toEqual({ holds: 'a pencil' });
		expect(runs()).toBe(1);

		const { report, kernel: kept } = await replay(await journal.read(), { keep: true });
		expect(report.diverged).toBe(false);
		expect(runs()).toBe(2);
		const after = await (kept as LoamKernel).call('desk-asked', {});
		await (kept as LoamKernel).dispose();
		expect(after.error?.code).toBe('APP_DISABLED');
	});

	it('case 3: native app switched off during group confirm lets running item 1 finish and still refuses item 2', async () => {
		const [began2, finished2] = [gate(), gate()];
		const made = await workspace({
			destructive: [],
			pause: async () => {
				began2.open();
				await finished2.opened;
			},
			answers: { 'picture-list': () => ({ pictures: 1 }) },
			scripts: {
				two: [
					{
						tools: [
							{ name: 'desk-look', input: { page: 1 } },
							{ name: 'desk-look', input: { page: 2 } },
						],
					},
					{ text: 'Done.' },
				],
			},
		});
		const { kernel, journal, replay } = made;
		data(await trust(kernel, true));
		data(
			await kernel.call('autonomy-set', {
				level: 'workspace',
				instance: 'desk',
				command: 'desk-look',
				mode: 'ask',
			})
		);
		const { session } = await send(kernel, 'script:two');
		const cards = data<{ confirmations: CopilotConfirmationCardV1[] }>(
			await kernel.call('copilot-session-get', { session, from: 1 })
		).confirmations;
		const ids = cards.map((c) => c.id) as [string, string];
		const confirming = kernel.call('confirmation-group-act', {
			group: cards[0]?.group as string,
			confirmations: ids,
			answer: 'confirm',
		});
		await began2.opened;
		data(await kernel.call('workspace-app-set', { instance: 'desk', enabled: false }));
		await tick();
		finished2.open();
		expect(data<{ results: unknown[] }>(await confirming).results).toMatchObject([
			{ confirmation: ids[0], state: 'confirmed' },
			{ confirmation: ids[1], state: 'failed', error: { code: 'CONFIRMATION_DECLINED' } },
		]);

		const entries = await journal.read();
		const { report } = await replay(entries);
		expect(report.diverged).toBe(false);
	});

	it('case 3: calling native app switched off while its confirmed app-to-app call runs', async () => {
		const [began, finished] = [gate(), gate()];
		let shelfRuns = 0;
		const callerManifest = {
			manifest_version: 4,
			protocol: 1,
			plugin: {
				id: 'caller',
				title: 'Caller',
				version: '0.1.0',
				description: 'Calls shelf.',
				kind: 'native',
				domains: ['caller'],
			},
			native: { entry: 'dist/native.js' },
			app: { scope_levels: ['workspace', 'project'] },
			grants: [{ name: 'calls', reason: 'Opens the shelf.' }],
			calls: [{ app: 'shelf', commands: ['shelf-open'] }],
			commands: [
				{
					name: 'caller-ask',
					title: 'Ask shelf',
					description: 'Call shelf-open.',
					effects: ['inspect'],
					expose: { agent: true, mcp: true, palette: true },
					input_schema: { type: 'object', properties: {}, additionalProperties: false },
				},
			],
		} as unknown as ManifestV6;
		const shelfManifest = {
			manifest_version: 4,
			protocol: 1,
			plugin: {
				id: 'shelf',
				title: 'Shelf',
				version: '0.1.0',
				description: 'Holds items.',
				kind: 'native',
				domains: ['shelf'],
			},
			native: { entry: 'dist/native.js' },
			app: { scope_levels: ['workspace', 'project'] },
			commands: [
				{
					name: 'shelf-open',
					title: 'Open shelf',
					description: 'Open the shelf once confirmed.',
					effects: ['inspect'],
					confirm_prompt: 'Open the shelf?',
					expose: { agent: true, mcp: true, palette: true, apps: true },
					input_schema: { type: 'object', properties: {}, additionalProperties: false },
				},
			],
		} as unknown as ManifestV6;
		const callerDef = defineApp({
			sdk: 1,
			handlers: {
				'caller-ask': (_input: unknown, context: AppCallContextV1) =>
					context.client.call('shelf-open', {}),
			},
		});
		const shelfDef = defineApp({
			sdk: 1,
			handlers: {
				'shelf-open': async () => {
					shelfRuns += 1;
					began.open();
					await finished.opened;
					return { success: true, data: { ok: true } };
				},
			},
		});
		const deployment = {
			deployment_version: 5,
			generation: 'one',
			workspace: { id: 'personal', name: 'Personal' },
			sandbox_origin: null,
			host: { kind: 'desktop' },
			apps: [
				{ instance: 'caller', app: 'caller', package: 'apps/caller/' },
				{ instance: 'shelf', app: 'shelf', package: 'apps/shelf/' },
			],
		} as unknown as ProjectionV5;
		const ports = createFixturePorts({
			'apps/caller/': { manifest: callerManifest, definition: callerDef },
			'apps/shelf/': { manifest: shelfManifest, definition: shelfDef },
		});
		const journal = new MemoryJournalSink();
		const { kernel } = await createKernelParts({
			store: new MemoryAdapter(),
			storeKind: 'memory',
			journal,
			auth: new MockAuthAdapter(),
			environment: createFixedEnvironment(),
			host: 'test',
			deployment,
			ports,
		});
		try {
			await kernel.startInstances();
			const id = pendingId((await kernel.call('caller-ask', {})) as Answer);
			const confirming = kernel.call('notification-act', { notification: id, answer: 'confirm' });
			await began.opened;
			data(await kernel.call('workspace-app-set', { instance: 'caller', enabled: false }));
			await tick();
			finished.open();
			expect(data(await confirming)).toEqual({ state: 'confirmed' });
			expect(shelfRuns).toBe(1);

			const { report, kernel: kept } = await replayKernel(await journal.read(), {
				deployment,
				ports,
				keep: true,
			});
			expect(report.diverged).toBe(false);
			expect(shelfRuns).toBe(2);
			const after = await (kept as LoamKernel).call('caller-ask', {});
			await (kept as LoamKernel).dispose();
			expect(after.error?.code).toBe('APP_DISABLED');
		} finally {
			await kernel.dispose();
		}
	});

	it.each(['APP_DISABLED', 'CONFIRMATION_DECLINED'] as const)(
		'case 3: native app switched off while its confirmed call forwards %s',
		async (forwardedCode) => {
			const [began, finished] = [gate(), gate()];
			const made = await workspace({
				destructive: [],
				pause: async () => {
					began.open();
					await finished.opened;
				},
				answers: {
					'picture-list': () => ({
						structuredContent: failure({
							code: forwardedCode,
							message: `Forwarded ${forwardedCode} from pictures`,
							suggestion: 'Check pictures',
						}),
						isError: true,
					}),
				},
			});
			const { kernel, journal, act, replay } = made;
			data(await trust(kernel, true));
			data(
				await kernel.call('autonomy-set', {
					level: 'workspace',
					instance: 'desk',
					command: 'desk-look',
					mode: 'ask',
				})
			);
			const id = pendingId((await kernel.agent.call('desk-look', {})) as Answer);
			const confirming = act(id, 'confirm');
			await began.opened;
			data(await kernel.call('workspace-app-set', { instance: 'desk', enabled: false }));
			await tick();
			finished.open();
			expect(data(await confirming)).toEqual({ state: 'confirmed' });

			const entries = await journal.read();
			const run = runOf(entries, id);
			expect(run.result.error?.code).toBe(forwardedCode);
			expect(run.result.error?.message).toBe(`Forwarded ${forwardedCode} from pictures`);
			expect((await replay(entries)).report.diverged).toBe(false);
		}
	);

	it.each(['trust revoked', 'switched off'] as const)(
		'case 3: connected app %s while its confirmed call runs replays cleanly and stays refused afterward',
		async (change) => {
			const made = await workspace();
			const { kernel, journal, act, outside, replay, runs } = made;
			data(await trust(kernel, true));
			const id = pendingId(await outside('pictures-picture-list'));
			const confirming = act(id, 'confirm');
			await made.began;
			if (change === 'trust revoked') {
				data(await trust(kernel, false));
			} else {
				data(await kernel.call('workspace-app-set', { instance: 'pictures', enabled: false }));
			}
			await tick();
			made.finish();
			expect(data(await confirming)).toEqual({ state: 'confirmed' });
			expect(runs()).toBe(1);

			const entries = await journal.read();
			const { report, kernel: kept } = await replay(entries, { keep: true });
			expect(report.diverged).toBe(false);
			expect(runs()).toBe(1); // Connected app is answered from record, never re-invoked.
			const after = await (kept as LoamKernel).agent.call('pictures-picture-list', {});
			await (kept as LoamKernel).dispose();
			expect(after.error?.code).toBe(
				change === 'trust revoked' ? 'COMMAND_NOT_EXPOSED' : 'APP_DISABLED'
			);
		}
	);

	it('case 3 tamper: replay still refuses an app acting after it was switched off or lost trust', async () => {
		// 1. App disabled BEFORE confirm began, then call tampered to succeed.
		{
			const made = await workspace();
			const { kernel, journal, act, replay } = made;
			const id = pendingId((await kernel.agent.call('desk-drawer', {})) as Answer);
			const confirming = act(id, 'confirm');
			await made.began;
			data(await kernel.call('workspace-app-set', { instance: 'desk', enabled: false }));
			await tick();
			made.finish();
			await confirming;
			const entries = structuredClone(await journal.read()) as JournalEntry[];
			const disable = entries.find((e) => e.command === 'workspace-app-set') as JournalEntry;
			const run = runOf(entries, id);
			const first = firstOf(entries, id);
			// Move disable's order & clock before confirm so it precedes the confirmed call.
			const disableTrace = disable.traceId as string;
			const base = disableTrace.slice(0, disableTrace.lastIndexOf('-'));
			const early = new Date(Date.parse(first.timestamp) - 60_000).toISOString();
			const earlyId = `${base}-1`;
			(disable as { traceId: string }).traceId = earlyId;
			(disable as { timestamp: string }).timestamp = early;
			(disable as { tape: unknown }).tape = {
				...disable.tape,
				clock: disable.tape?.clock.map(() => Date.parse(early)),
			};
			(disable.result as { data: { updatedAt: number } }).data.updatedAt = Date.parse(early);
			(disable.result as { metadata: { traceId: string } }).metadata.traceId = earlyId;
			// Nor does any entry say that the app was on, as those of a call it was switched off under do (#5933).
			for (const { context } of entries)
				delete (context as { passed?: unknown } | undefined)?.passed;
			await expect(replay(entries)).rejects.toMatchObject({
				...DIVERGED,
				details: { firstDifference: { seq: run.seq } },
			});
		}

		// 2. Non-confirmed call after disable tampered to succeed.
		{
			const made = await workspace();
			const { kernel, journal, replay } = made;
			data(await kernel.call('workspace-app-set', { instance: 'desk', enabled: false }));
			const refused = await kernel.call('desk-asked', {});
			expect(refused.error?.code).toBe('APP_DISABLED');
			const entries = structuredClone(await journal.read()) as JournalEntry[];
			const last = entries.at(-1) as JournalEntry;
			(last as { result: CommandResult }).result = {
				success: true,
				data: { confirmations: [] },
			};
			await expect(replay(entries)).rejects.toMatchObject({
				...DIVERGED,
				details: { firstDifference: { seq: last.seq } },
			});
		}

		// 3. Slot confirm disabled BEFORE overlay-dismiss tampered to succeed.
		{
			const made = await workspace();
			const { kernel, journal, replay } = made;
			const running = kernel.call('desk-drawer', {});
			let overlayId: string | undefined;
			await expect
				.poll(
					async () => {
						const overlays = data<{ overlays: Array<{ overlayId: string; kind: string }> }>(
							await kernel.call('overlay-list', {})
						).overlays;
						overlayId = overlays.find((o) => o.kind === 'prompt')?.overlayId;
						return overlayId;
					},
					{ interval: 1 }
				)
				.toBeDefined();
			data(await kernel.call('workspace-app-set', { instance: 'desk', enabled: false }));
			data(
				await kernel.call('overlay-dismiss', { overlayId: overlayId as string, result: 'confirm' })
			);
			const refused = (await running) as Answer;
			expect(refused.error?.code).toBe('CONFIRMATION_DECLINED');
			const entries = structuredClone(await journal.read()) as JournalEntry[];
			const slotRun = entries.at(-1) as JournalEntry;
			delete (slotRun.context as { replay?: unknown }).replay;
			(slotRun as { result: CommandResult }).result = {
				success: true,
				data: { holds: 'a pencil' },
			};
			await expect(replay(entries)).rejects.toMatchObject({
				...DIVERGED,
				details: { firstDifference: { seq: slotRun.seq } },
			});
		}

		// 4. Connected app loses trust: subsequent agent call and pending confirm still refused (replay never lets it act).
		{
			const made = await workspace();
			const { kernel, journal, act, outside, replay } = made;
			data(await trust(kernel, true));
			data(
				await kernel.call('autonomy-set', {
					level: 'workspace',
					instance: 'pictures',
					command: 'pictures-picture-make',
					mode: 'ask',
				})
			);
			const id = pendingId(await outside('pictures-picture-make'));
			data(await trust(kernel, false));
			const refused = await kernel.agent.call('pictures-picture-make', {});
			expect(refused.error?.code).toBe('COMMAND_NOT_EXPOSED');
			expect(data(await act(id, 'confirm'))).toEqual({ state: 'declined', reason: 'access' });
			const entries = await journal.read();
			expect((await replay(entries)).report.diverged).toBe(false);
			// Tamper the post-trust-loss confirm to claim confirmed: replay must refuse it.
			const tampered = structuredClone(entries) as JournalEntry[];
			const postAct = tampered.find((e) => e.command === 'notification-act') as JournalEntry;
			(postAct.result as { data: unknown }).data = { state: 'confirmed' };
			await expect(replay(tampered)).rejects.toMatchObject({
				...DIVERGED,
				details: { firstDifference: { seq: postAct.seq } },
			});
		}
	});

	// ── Case 4: confirm group's first question alone just as group is confirmed ──

	it.each(['while alone runs', 'once alone finishes'] as const)(
		'case 4: confirming a group’s first question alone just as the whole group is confirmed (%s)',
		async (timing) => {
			const store = new Held();
			const { journal, act, replay, ids, together, reads, goes, count } = await grouped({ store });
			let alone: Promise<CommandResult> | undefined;
			store.at(NOTIFICATION_TABLE, 1, async () => {
				alone = act(ids[0], 'confirm');
				await tick();
			});
			if (timing === 'once alone finishes') {
				goes[0].open();
				goes[1].open();
			}
			const groupPromise = together();
			if (timing === 'while alone runs') {
				await reads[0].opened;
				const groupRes = data<{ results: unknown[] }>(await groupPromise);
				expect(groupRes.results).toMatchObject([
					{ confirmation: ids[0], state: 'failed', error: { code: 'CONFIRMATION_GROUP_CHANGED' } },
				]);
				goes[0].open();
				goes[1].open();
			} else {
				const groupRes = data<{ results: unknown[] }>(await groupPromise);
				expect(groupRes.results).toMatchObject([
					{ confirmation: ids[0], state: 'failed', error: { code: 'CONFIRMATION_GROUP_CHANGED' } },
				]);
			}
			expect(data(await (alone as Promise<CommandResult>))).toEqual({ state: 'confirmed' });
			expect(count()).toBe(1);

			const entries = await journal.read();
			const { report, kernel: kept } = await replay(entries, { keep: true });
			expect(report.diverged).toBe(false);
			expect(count()).toBe(1); // Connected app answered from record, never run again.
			const rows = await inboxOf(kept as LoamKernel);
			await (kept as LoamKernel).dispose();
			const stateOf = (id: string) =>
				(
					rows.find((r) => (r as { id?: string }).id === id)?.confirmation as
						| { state?: string }
						| undefined
				)?.state;
			expect(stateOf(ids[0])).toBe('confirmed');
			expect(stateOf(ids[1])).toBe('pending');
		}
	);

	it('case 4: declining a group’s first question alone just as the whole group is confirmed', async () => {
		const store = new Held();
		const { journal, act, replay, ids, together, count } = await grouped({ store });
		let alone: Promise<CommandResult> | undefined;
		store.at(NOTIFICATION_TABLE, 1, async () => {
			alone = act(ids[0], 'decline');
			await tick();
		});
		const groupRes = data<{ results: unknown[] }>(await together());
		expect(groupRes.results).toMatchObject([
			{ confirmation: ids[0], state: 'failed', error: { code: 'CONFIRMATION_GROUP_CHANGED' } },
		]);
		expect(data(await (alone as Promise<CommandResult>))).toEqual({ state: 'declined' });
		expect(count()).toBe(0);

		const entries = await journal.read();
		const { report, kernel: kept } = await replay(entries, { keep: true });
		expect(report.diverged).toBe(false);
		expect(count()).toBe(0);
		const rows = await inboxOf(kept as LoamKernel);
		await (kept as LoamKernel).dispose();
		const stateOf = (id: string) =>
			(
				rows.find((r) => (r as { id?: string }).id === id)?.confirmation as
					| { state?: string }
					| undefined
			)?.state;
		expect(stateOf(ids[0])).toBe('declined');
		expect(stateOf(ids[1])).toBe('pending');
	});

	it('case 4 tamper: group starting after the individual run began or settled still stops replay', async () => {
		const { journal, act, replay, ids, together, goes } = await grouped();
		let groupPromise: Promise<CommandResult> | undefined;
		const settled = journal.at(
			(e) => e.command === 'prompt-settle',
			async () => {
				groupPromise = together();
				await groupPromise;
			}
		);
		goes[0].open();
		goes[1].open();
		expect(data(await act(ids[0], 'confirm'))).toEqual({ state: 'confirmed' });
		await settled;
		const liveGroup = await (groupPromise as Promise<CommandResult>);
		expect(liveGroup.success).toBe(false);
		expect(liveGroup.error?.code).toBe('CONFIRMATION_GROUP_CHANGED');

		const entries = await journal.read();
		expect((await replay(entries)).report.diverged).toBe(false);

		// Tamper the post-settle top-level error into an impossible per-item CONFIRMATION_GROUP_CHANGED result.
		const tampered = structuredClone(entries) as JournalEntry[];
		const groupEntry = tampered.find((e) => e.command === 'confirmation-group-act') as JournalEntry;
		(groupEntry as { result: CommandResult }).result = {
			success: true,
			data: {
				group: (groupEntry.input as { group: string }).group,
				answer: 'confirm',
				results: [
					{
						confirmation: ids[0],
						state: 'failed',
						error: {
							code: 'CONFIRMATION_GROUP_CHANGED',
							message: `Confirmation '${ids[0]}' changed before it could run`,
							suggestion:
								'Re-read pending confirmations with copilot-session-get or notification-list and review the updated group before confirming',
						},
					},
				],
			},
			metadata: groupEntry.result.metadata,
		};
		await expect(replay(tampered)).rejects.toMatchObject({
			...DIVERGED,
			details: { firstDifference: { seq: groupEntry.seq } },
		});
	});

	it('case 4 tamper: group claiming first item changed with no overlapping alone confirm still stops replay', async () => {
		const store = new Held();
		const { journal, act, replay, ids, together, reads, goes } = await grouped({ store });
		let alone: Promise<CommandResult> | undefined;
		store.at(NOTIFICATION_TABLE, 1, async () => {
			alone = act(ids[0], 'confirm');
			await tick();
		});
		const groupPromise = together();
		await reads[0].opened;
		await groupPromise;
		goes[0].open();
		goes[1].open();
		await alone;
		const entries = await journal.read();

		// 1. Remove the alone confirm and its run/settle from the journal.
		const run = runOf(entries, ids[0]);
		const first = firstOf(entries, ids[0]);
		const stripped = renumbered(
			entries.filter((e) => e !== run && e !== first && e.command !== 'prompt-settle')
		);
		await expect(replay(stripped)).rejects.toMatchObject(DIVERGED);

		// 2. Change the group result's error code from CONFIRMATION_GROUP_CHANGED to CONFIRMATION_DECLINED.
		const badCode = structuredClone(entries) as JournalEntry[];
		const groupEntry = badCode.find((e) => e.command === 'confirmation-group-act') as JournalEntry;
		const firstGroupResult = (
			groupEntry.result as {
				data: { results: Array<{ error?: { code: string } }> };
			}
		).data.results[0] as { error: { code: string } };
		firstGroupResult.error.code = 'CONFIRMATION_DECLINED';
		await expect(replay(badCode)).rejects.toMatchObject({
			...DIVERGED,
			details: { firstDifference: { seq: groupEntry.seq } },
		});

		// 3. Name the second item (`ids[1]`) instead of the first item (`ids[0]`) as the sole failed item.
		const wrongItem = structuredClone(entries) as JournalEntry[];
		const wrongGroup = wrongItem.find(
			(e) => e.command === 'confirmation-group-act'
		) as JournalEntry;
		const wrongFirst = (
			wrongGroup.result as {
				data: { results: Array<{ confirmation: string }> };
			}
		).data.results[0] as { confirmation: string };
		wrongFirst.confirmation = ids[1];
		await expect(replay(wrongItem)).rejects.toMatchObject({
			...DIVERGED,
			details: { firstDifference: { seq: wrongGroup.seq } },
		});
	});
});
