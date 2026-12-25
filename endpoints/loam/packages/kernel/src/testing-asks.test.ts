/**
 * A replay of a question an app's nested call raised (#5694): the journal reads to its end, whoever called the app,
 * whatever the person answered and whatever read the confirmation after, and one whose question or answer was changed
 * or left out still stops.
 */
import type { CommandResult, JournalEntry, MemoryJournalSink } from '@lushly-dev/afd-core';
import { afterEach, describe, expect, it } from 'vitest';
import {
	data,
	disposeAll,
	type SetupOptions,
	send,
	setup,
} from './copilot/fixtures/trusted-app.js';
import { createInboundDispatcher } from './inbound/index.js';
import { type ReplayKernelOptions, replayKernel } from './testing.js';
import type { LoamKernel } from './types.js';

afterEach(disposeAll);

type Answer = { error?: { code: string; details?: { notification?: string } }; data?: unknown };

/** Desk, and an agent outside Loam, for which Desk's read of Pictures asks: Pictures is not trusted. */
async function desk(options: SetupOptions = {}) {
	const made = await setup({ desk: true, ...options });
	const inbound = createInboundDispatcher({
		agent: made.kernel.agent,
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
	const act = async (notification: string, answer: 'confirm' | 'decline') =>
		data(await made.kernel.call('notification-act', { notification, answer }));
	/** The person's inbox, whole: every field of the confirmation a person or an app is shown. */
	const inbox = () => made.kernel.call('notification-list', { kind: 'confirmation', body: true });
	const replay = (entries: readonly JournalEntry[], more: Partial<ReplayKernelOptions> = {}) =>
		replayKernel(entries, { deployment: made.deployment, ports: made.ports, ...more });
	return { ...made, outside, act, inbox, replay };
}

/** A pause for Desk's handlers, which `go` ends for good. */
function pausing() {
	let go = () => {};
	const paused = new Promise<void>((resolve) => {
		go = resolve;
	});
	return { pause: () => paused, go: () => go() };
}

const pendingId = (answer: Answer): string => {
	expect(answer.error?.code, JSON.stringify(answer)).toBe('CONFIRMATION_PENDING');
	return answer.error?.details?.notification as string;
};

/** Each confirmation listed, less when it was answered: a confirm's is the act's in a replay, as for any call. */
const rowsOf = (listed: unknown) =>
	data<{ notifications: Array<{ confirmation: { answeredAt?: number } }> }>(
		listed as CommandResult
	).notifications.map(({ confirmation: { answeredAt: _at, ...confirmation }, ...row }) => ({
		...row,
		confirmation,
	}));

const nestedAsk = (entries: readonly JournalEntry[]) =>
	entries.find(
		({ command, context }) => command === 'pictures-picture-list' && context?.parent !== undefined
	) as JournalEntry;

/** A copilot's script that calls Desk's read. */
const LOOK = { look: [{ tools: [{ name: 'desk-look', input: {} }] }, { text: 'Done.' }] };

/** The journal without `dropped`, numbered again, so nothing but what is missing can stop its replay. */
const without = (entries: readonly JournalEntry[], dropped: (entry: JournalEntry) => boolean) =>
	entries.filter((entry) => !dropped(entry)).map((entry, index) => ({ ...entry, seq: index + 1 }));

describe('a question an app’s nested call raised, replayed (#5694)', () => {
	it.each(['confirm', 'decline'] as const)(
		'reads the journal to its end when the person’s answer is %s',
		async (answer) => {
			const { journal, outside, act, inbox, replay } = await desk();
			const notification = pendingId(await outside('desk-look'));
			await outside('confirmation-get', { notification });
			await inbox();
			await act(notification, answer);
			await outside('confirmation-get', { notification });
			// Asked again: the outcome the person's confirm stored, or a refusal the declined question counts.
			const again = await outside('desk-look');
			expect(again.error?.code).toBe(answer === 'confirm' ? undefined : 'CONFIRMATION_DECLINED');
			const counted = JSON.stringify(await inbox()).includes('"declinedAgain":1');
			expect(counted).toBe(answer === 'decline');
			const { report } = await replay(await journal.read());
			expect(report.diverged).toBe(false);
		}
	);

	it('keeps the confirmation for a call by Loam’s own copilot, which a destructive command asks', async () => {
		const { kernel, journal, act, inbox, replay } = await desk({
			destructive: ['picture-list'],
			scripts: LOOK,
		});
		await send(kernel, 'script:look');
		const notification = pendingId(nestedAsk(await journal.read()).result as Answer);
		await inbox();
		await act(notification, 'confirm');
		await inbox();
		const { report } = await replay(await journal.read());
		expect(report.diverged).toBe(false);
	});

	it.each(['confirm', 'decline'] as const)(
		'keeps the confirmation for a call the person made, of the app’s own command that asks, on %s',
		async (answer) => {
			const { kernel, journal, act, inbox, replay } = await desk();
			const notification = pendingId((await kernel.call('desk-peek', {})) as Answer);
			await inbox();
			await act(notification, answer);
			await inbox();
			const { report } = await replay(await journal.read());
			expect(report.diverged).toBe(false);
		}
	);

	it('keeps one raised two calls deep, under an app’s call the replay answers from its record', async () => {
		const { journal, outside, act, replay } = await desk();
		const notification = pendingId(await outside('desk-tour'));
		await act(notification, 'confirm');
		await outside('confirmation-get', { notification });
		const { report } = await replay(await journal.read());
		expect(report.diverged).toBe(false);
	});

	it('reads one answered while the call that raised it still ran', async () => {
		const { pause, go } = pausing();
		const { journal, outside, act, replay } = await desk({ pause });
		const looking = outside('desk-look');
		await expect.poll(async () => nestedAsk(await journal.read())).toBeDefined();
		const { result } = nestedAsk(await journal.read());
		const notification = pendingId(result as Answer);
		const acted = act(notification, 'confirm');
		await new Promise((resolve) => setTimeout(resolve, 20));
		go();
		await Promise.all([looking, acted]);
		await outside('confirmation-get', { notification });
		const { report } = await replay(await journal.read());
		expect(report.diverged).toBe(false);
	});

	it('keeps one whose page ended before the call that raised it did', async () => {
		const { journal, outside, replay } = await desk();
		const notification = pendingId(await outside('desk-look'));
		await outside('confirmation-get', { notification });
		// The read came from the next page, and the outer call left no entry.
		const entries = without(await journal.read(), ({ command }) => command === 'desk-look').map(
			(entry) =>
				entry.command === 'confirmation-get'
					? {
							...entry,
							traceId: 'loam-nextpage-1',
							result: {
								...entry.result,
								metadata: { ...entry.result.metadata, traceId: 'loam-nextpage-1' },
							},
						}
					: entry
		);
		const { report } = await replay(entries);
		expect(report.diverged).toBe(false);
	});
});

/** Until the journal holds `count` entries of `command`. */
const until = (journal: MemoryJournalSink, command: string, count = 1) =>
	expect
		.poll(async () => (await journal.read()).filter((entry) => entry.command === command).length)
		.toBe(count);

describe('a question raised while the call above it ran on (#5694)', () => {
	it.each([
		['the app was opened', 'desk-peek', 'desk-drawer', 'app-open', { instance: 'desk' }],
		[
			'the connected app was trusted',
			'desk-look',
			'pictures-picture-list',
			'workspace-app-set',
			{ instance: 'pictures', trusted: true },
		],
		[
			'the connected app was turned off',
			'desk-look',
			'pictures-picture-list',
			'workspace-app-set',
			{ instance: 'pictures', enabled: false },
		],
	] as const)('is asked in the state it was asked in when %s after it', async (...row) => {
		const [, outer, inner, change, input] = row;
		const { pause, go } = pausing();
		const { kernel, journal, outside, replay } = await desk({ pause });
		const calling = outer === 'desk-peek' ? kernel.call(outer, {}) : outside(outer);
		await until(journal, inner);
		data(await kernel.call(change, input));
		go();
		pendingId((await calling) as Answer);
		const entries = await journal.read();
		const order = entries.map(({ command }) => command);
		expect(order.lastIndexOf(change)).toBeGreaterThan(order.indexOf(inner));
		expect(order.lastIndexOf(change)).toBeLessThan(order.indexOf(outer));
		expect((await replay(entries)).report.diverged).toBe(false);
	});

	it('is not seen by a read that began before it and was journaled after it', async () => {
		const { kernel, journal, outside, replay } = await desk();
		const read = async () =>
			JSON.stringify(data(await kernel.agent.call('notification-list', { kind: 'confirmation' })));
		const before = await read();
		pendingId(await outside('desk-look'));
		expect(await read()).not.toBe(before);
		// The order the journal keeps when the first read waits on another call's write (`journal-order.ts`).
		const entries = [...(await journal.read())];
		const at = entries.findIndex(({ command }) => command === 'notification-list');
		const [first] = entries.splice(at, 1) as [JournalEntry];
		const nested = entries.findIndex(({ command }) => command === 'pictures-picture-list');
		expect(entries[nested + 1]?.command).toBe('desk-look');
		entries.splice(nested + 1, 0, first);
		expect((await replay(without(entries, () => false))).report.diverged).toBe(false);
	});

	/** `desk-insist`, its first question declined before it asks again: the person's call, or an agent's. */
	async function insisted(read: 'desk-drawer' | 'pictures-picture-list' = 'desk-drawer') {
		const { pause, go } = pausing();
		const made = await desk({ pause });
		const calling =
			read === 'desk-drawer'
				? made.kernel.call('desk-insist', {})
				: made.outside('desk-insist', { pictures: true });
		await until(made.journal, read);
		const first = (await made.journal.read()).find(({ command }) => command === read);
		const acting = made.act(pendingId(first?.result as Answer), 'decline');
		await new Promise((resolve) => setTimeout(resolve, 20));
		go();
		expect(((await calling) as Answer).error?.code).toBe('CONFIRMATION_DECLINED');
		await acting;
		return made;
	}

	it.each(['desk-drawer', 'pictures-picture-list'] as const)(
		'counts a second call of %s refused for a decline journaled after it',
		async (read) => {
			const { journal, inbox, replay } = await insisted(read);
			const entries = await journal.read();
			const order = entries.map(({ command }) => command);
			expect(order.indexOf('notification-act')).toBeGreaterThan(order.lastIndexOf(read));
			const { report, kernel: kept } = await replay(entries, { keep: true });
			expect(report.diverged).toBe(false);
			const query = { kind: 'confirmation', body: true };
			const replayed = rowsOf(await (kept as LoamKernel).call('notification-list', query));
			await (kept as LoamKernel).dispose();
			expect(JSON.stringify(replayed)).toContain('"declinedAgain":1');
			expect(replayed).toEqual(rowsOf(await inbox()));
		}
	);

	it('leaves alone a refusal its app passed on, on a page that ended after the app was turned off', async () => {
		const { pause, go } = pausing();
		let paused = false;
		const { kernel, journal, act, outside, replay } = await desk({
			pause: async () => (paused ? pause() : undefined),
		});
		await act(pendingId(await outside('desk-look')), 'decline');
		paused = true;
		const touring = outside('desk-tour');
		await until(journal, 'pictures-picture-list', 2);
		data(await kernel.call('workspace-app-set', { instance: 'desk', enabled: false }));
		go();
		expect((await touring).error?.code).toBe('CONFIRMATION_DECLINED');
		const entries = without(await journal.read(), ({ command }) => command === 'desk-tour');
		expect(entries.at(-1)).toMatchObject({ command: 'desk-look', context: { caller: 'desk' } });
		expect((await replay(entries)).report.diverged).toBe(false);
	});

	it('stops when the journal goes on without that decline', async () => {
		const { kernel, journal, replay } = await insisted();
		data(await kernel.call('app-open', { instance: 'desk' }));
		const missing = without(
			await journal.read(),
			({ command }) => command === 'notification-act' || command === 'prompt-settle'
		);
		await expect(replay(missing)).rejects.toMatchObject({
			code: 'REPLAY_DIVERGED',
			details: { firstDifference: { command: 'desk-drawer' } },
		});
	});

	it('reads a journal that ends before that decline, and names the entry one was cut at', async () => {
		const { journal, replay } = await insisted();
		const entries = await journal.read();
		const outer = entries.findIndex(({ command }) => command === 'desk-insist');
		expect(entries.slice(outer).map(({ command }) => command)).toEqual([
			'desk-insist',
			'notification-act',
		]);
		for (const end of [outer, outer + 1])
			expect((await replay(entries.slice(0, end))).report.diverged).toBe(false);
		const cut = entries.map((entry, index) =>
			index === outer ? ({ ...entry, unreplayable: true } as JournalEntry) : entry
		);
		await expect(replay(cut)).rejects.toMatchObject({
			code: 'REPLAY_ENTRY_TRUNCATED',
			details: { command: 'desk-insist' },
		});
	});

	/** Ended by the person or the app while `desk-insist` runs, which then asks again. */
	const ends = ['decline', 'withdraw'] as const;
	async function ended(how: (typeof ends)[number], pause: () => Promise<void>) {
		const made = await desk({ pause });
		const { kernel, journal } = made;
		const calling = kernel.call('desk-insist', {});
		await until(journal, 'desk-drawer');
		const first = (await journal.read()).find(({ command }) => command === 'desk-drawer');
		const notification = pendingId(first?.result as Answer);
		const end = () =>
			how === 'decline'
				? made.act(notification, 'decline')
				: made.kernel.appPort('desk').call('confirmation-withdraw', { notification });
		return { ...made, calling, end };
	}

	it.each(ends)('reads a journal whose %s still waits for another running call', async (how) => {
		const [insisting, looking] = [pausing(), pausing()];
		const pauses = [insisting, looking];
		const { kernel, journal, outside, calling, end, replay } = await ended(how, () =>
			(pauses.shift() ?? insisting).pause()
		);
		const looked = outside('desk-look');
		await until(journal, 'pictures-picture-list');
		const ending = end();
		await new Promise((resolve) => setTimeout(resolve, 20));
		insisting.go();
		await calling;
		await kernel.call('layout-get', {});
		const entries = [...(await journal.read())];
		const order = entries.map(({ command }) => command);
		expect(order.indexOf('layout-get')).toBeGreaterThan(order.indexOf('desk-insist'));
		expect(order).not.toContain('desk-look');
		expect(order.some((name) => /^(notification-act|confirmation-withdraw)$/.test(name))).toBe(
			false
		);
		looking.go();
		await Promise.all([looked, ending]);
		expect((await replay(entries)).report.diverged).toBe(false);
		expect((await replay(await journal.read())).report.diverged).toBe(false);
	});

	it.each(ends)(
		'reads a journal whose page closed before the %s was journaled, and went on',
		async (how) => {
			const { pause, go } = pausing();
			const { kernel, journal, store, act, inbox, replay } = await desk({ pause });
			const calling = kernel.call('desk-peek', {});
			await until(journal, 'desk-drawer');
			const asked = (await journal.read()).find(({ command }) => command === 'desk-drawer');
			const notification = pendingId(asked?.result as Answer);
			const ending =
				how === 'decline'
					? act(notification, 'decline')
					: kernel.appPort('desk').call('confirmation-withdraw', { notification });
			await expect
				.poll(async () => JSON.stringify(await inbox()))
				.toContain(how === 'decline' ? '"declined"' : '"withdrawn"');
			// The page closes here: the call that ran and the answer leave no entry. The next page has the store alone.
			const closed = [...(await journal.read())];
			const next = await desk({ store });
			const again = (await next.kernel.call('desk-peek', {})) as Answer;
			expect(again.error?.code).toBe(
				how === 'decline' ? 'CONFIRMATION_DECLINED' : 'CONFIRMATION_PENDING'
			);
			data(await next.kernel.call('app-open', { instance: 'desk' }));
			const entries = without([...closed, ...(await next.journal.read())], () => false);
			go();
			await Promise.all([calling, ending]);
			expect(entries.map(({ command }) => command)).not.toContain('notification-act');
			expect((await replay(entries)).report.diverged).toBe(false);
		}
	);

	it.each(ends)('is not asked again for an entry other than its %s', async (how) => {
		const [first, second] = [pausing(), pausing()];
		const pauses = [first, second];
		const { kernel, journal, calling, end, replay } = await ended(how, () =>
			(pauses.shift() ?? first).pause()
		);
		const ending = end();
		await new Promise((resolve) => setTimeout(resolve, 20));
		first.go();
		await until(journal, 'desk-drawer', 2);
		data(await kernel.call('workspace-app-set', { instance: 'desk', enabled: false }));
		const entries = [...(await journal.read())];
		expect(entries.at(-1)?.command).toBe('workspace-app-set');
		second.go();
		await Promise.all([calling, ending]);
		expect((await replay(entries)).report.diverged).toBe(false);
	});

	it('asks a second time after the app withdrew its first question', async () => {
		const { pause, go } = pausing();
		const { kernel, journal, inbox, replay } = await desk({ pause });
		const calling = kernel.call('desk-insist', {});
		await until(journal, 'desk-drawer');
		const first = (await journal.read()).find(({ command }) => command === 'desk-drawer');
		const notification = pendingId(first?.result as Answer);
		const withdrawing = kernel.appPort('desk').call('confirmation-withdraw', { notification });
		await new Promise((resolve) => setTimeout(resolve, 20));
		go();
		expect(pendingId((await calling) as Answer)).not.toBe(notification);
		data(await withdrawing);
		const entries = await journal.read();
		expect(entries.at(-1)?.command).toBe('confirmation-withdraw');
		const { report, kernel: kept } = await replay(entries, { keep: true });
		expect(report.diverged).toBe(false);
		const query = { kind: 'confirmation', body: true };
		const replayed = rowsOf(await (kept as LoamKernel).call('notification-list', query));
		await (kept as LoamKernel).dispose();
		expect(replayed).toHaveLength(2);
		expect(replayed).toEqual(rowsOf(await inbox()));
	});

	it('keeps one asked by a call that ended after the call above it', async () => {
		const { kernel, journal, act, inbox, replay } = await desk();
		data(await kernel.call('desk-leave', {}));
		await until(journal, 'desk-drawer');
		const entries = await journal.read();
		const nested = entries.find(({ command }) => command === 'desk-drawer') as JournalEntry;
		expect(entries.indexOf(nested)).toBeGreaterThan(
			entries.findIndex(({ command }) => command === 'desk-leave')
		);
		await act(pendingId(nested.result as Answer), 'decline');
		await kernel.call('confirmation-list', {});
		await inbox();
		expect((await replay(await journal.read())).report.diverged).toBe(false);
	});
});

describe('the inbox a replay keeps, and who may ask (#5694)', () => {
	it.each(['confirm', 'decline'] as const)('is the live one after a %s', async (answer) => {
		const { journal, outside, act, inbox, replay } = await desk();
		await act(pendingId(await outside('desk-look')), answer);
		await outside('desk-look');
		const { kernel } = await replay(await journal.read(), { keep: true });
		const query = { kind: 'confirmation', body: true };
		const replayed = rowsOf(await (kernel as LoamKernel).call('notification-list', query));
		await (kernel as LoamKernel).dispose();
		const live = rowsOf(await inbox());
		expect(JSON.stringify(live).includes('"declinedAgain":1')).toBe(answer === 'decline');
		expect(replayed).toEqual(live);
	});

	it('holds one question a notice’s action asked, which the replay runs again', async () => {
		const { kernel, journal, act, inbox, replay } = await desk();
		const pushed = data<{ notification: { id: string } }>(
			await kernel.appPort('desk').call('notification-push', {
				title: 'The drawer waits',
				action: { command: 'desk-peek', label: 'Peek' },
			})
		);
		await kernel.call('notification-act', { notification: pushed.notification.id });
		const nested = (await journal.read()).find(({ command }) => command === 'desk-drawer');
		await act(pendingId(nested?.result as Answer), 'decline');
		const { kernel: kept, report } = await replay(await journal.read(), { keep: true });
		expect(report.diverged).toBe(false);
		const query = { kind: 'confirmation', body: true };
		const replayed = rowsOf(await (kept as LoamKernel).call('notification-list', query));
		await (kept as LoamKernel).dispose();
		expect(replayed).toHaveLength(1);
		expect(replayed).toEqual(rowsOf(await inbox()));
	});

	it.each(['desk-look', 'desk-peek'])(
		'stops at a question of %s in the name of an app that may not ask it',
		async (outer) => {
			const { journal, outside, replay } = await desk({ builtIn: true });
			pendingId(await outside(outer));
			const changed = structuredClone(await journal.read()) as JournalEntry[];
			const nested = changed.find(({ context }) => context?.parent !== undefined) as JournalEntry;
			(nested.context as { caller: string }).caller = 'probe';
			await expect(replay(changed)).rejects.toMatchObject({
				code: 'REPLAY_DIVERGED',
				details: { firstDifference: { command: nested.command } },
			});
			// The app that did ask may.
			expect((await replay(await journal.read())).report.diverged).toBe(false);
		}
	);

	it('is the person’s own on a hosted server, whose calls carry a principal', async () => {
		const hosted: Pick<ReplayKernelOptions, 'gate' | 'identity'> = {
			gate: 'principal',
			identity: {
				mode: 'provider',
				organization: 'acme',
				path: 'api/auth',
				methods: ['passkey'],
			},
		};
		const { kernel, parts, journal, replay } = await desk({
			kernel: { ...hosted, host: 'hosted' },
		});
		await kernel.call('shell-info-get');
		const as = async (name: string, input: unknown = {}) => {
			const principal = parts.admitPrincipal?.({
				actor: { kind: 'human', id: 'olu' },
				person: 'olu',
				role: 'owner',
				digest: 'd',
			});
			if (!principal || !parts.callAs) throw new Error('missing principal gate');
			const result = await parts.callAs(principal, name, input, { workspace: 'personal' });
			parts.retirePrincipal?.(principal);
			return result as Answer;
		};
		const notification = pendingId(await as('desk-peek'));
		expect(
			(await as('notification-act', { notification, answer: 'decline' })).error
		).toBeUndefined();
		expect((await as('desk-peek')).error?.code).toBe('CONFIRMATION_DECLINED');
		const members = new Map([['olu', 'owner' as const]]);
		const { report } = await replay(await journal.read(), {
			...hosted,
			membership: { mode: 'provider', members, digest: 'd' },
		});
		expect(report.diverged).toBe(false);
	});
});

describe('a changed or missing answer to it still stops the replay (#5694)', () => {
	async function answered() {
		const made = await desk();
		const notification = pendingId(await made.outside('desk-look'));
		await made.act(notification, 'confirm');
		await made.outside('confirmation-get', { notification });
		return { ...made, notification, entries: await made.journal.read() };
	}
	const diverged = { code: 'REPLAY_DIVERGED' };

	it('stops at an answer changed to a decline', async () => {
		const { entries, replay } = await answered();
		const changed = entries.map((entry) =>
			entry.command === 'notification-act'
				? { ...entry, input: { ...(entry.input as object), answer: 'decline' } }
				: entry
		);
		await expect(replay(changed)).rejects.toMatchObject(diverged);
	});

	it('stops at a confirmed outcome changed from the one that ran', async () => {
		const { entries, replay } = await answered();
		const changed = structuredClone(entries) as JournalEntry[];
		const settled = changed.find(({ command }) => command === 'prompt-settle') as JournalEntry;
		(settled.input as { settle: { result: unknown } }).settle.result = { success: true, data: 1 };
		await expect(replay(changed)).rejects.toMatchObject(diverged);
	});

	it('stops at the read that saw an answer the journal lacks', async () => {
		const { entries, notification, replay } = await answered();
		const act = entries.find(({ command }) => command === 'notification-act') as JournalEntry;
		const missing = without(
			entries,
			(entry) =>
				entry === act ||
				entry.command === 'prompt-settle' ||
				entry.context?.confirmation === notification
		);
		expect(missing.length).toBe(entries.length - 3);
		await expect(replay(missing)).rejects.toMatchObject({
			...diverged,
			details: { firstDifference: { command: 'confirmation-get' } },
		});
	});

	it('stops at a question the replay asks otherwise, or not at all', async () => {
		const at = { ...diverged, details: { firstDifference: { command: 'pictures-picture-list' } } };
		const { journal, outside, replay } = await desk();
		pendingId(await outside('desk-look'));
		// Every entry tells of the same other time, so only the question itself differs.
		const later = structuredClone(await journal.read()) as JournalEntry[];
		for (const { result } of later) {
			const details = result.error?.details as { expiresAt?: number } | undefined;
			if (details?.expiresAt !== undefined) details.expiresAt += 1;
		}
		await expect(replay(later)).rejects.toMatchObject(at);
		// The server no longer says its read destroys anything, so nothing holds the same call.
		const held = await desk({ destructive: ['picture-list'], scripts: LOOK });
		await send(held.kernel, 'script:look');
		const entries = structuredClone(await held.journal.read()) as JournalEntry[];
		pendingId(nestedAsk(entries).result as Answer);
		for (const { command, result } of entries) {
			if (command !== 'app-instance-refresh') continue;
			const { catalog } = result.data as { catalog: { commands: Array<{ destructive: boolean }> } };
			for (const each of catalog.commands) each.destructive = false;
		}
		await expect(held.replay(entries)).rejects.toMatchObject(at);
	});
});
