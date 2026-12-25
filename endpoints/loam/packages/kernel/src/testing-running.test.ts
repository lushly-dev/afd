/**
 * A replay of a question withdrawn, or answered again, while the call its first confirm started still ran (#5834): the
 * second action is answered as it was live, the call runs once, and a journal whose second answer was changed, or whose
 * confirmed run is not in it, still stops.
 */
import { type CommandResult, type JournalEntry, MemoryJournalSink } from '@lushly-dev/afd-core';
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
import { NOTIFICATION_TABLE, type ReplayKernelOptions, replayKernel } from './testing.js';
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
