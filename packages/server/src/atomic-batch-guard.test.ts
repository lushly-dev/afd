/**
 * The guard of an atomic batch's idempotency key (`spec/atomic-batch.md`, A13) beyond the shared
 * vectors: running and crashed batches, a store that fails, the record's lifetime and which caller
 * a refusal reaches (#5692).
 */
import {
	type BatchRequest,
	type CommandContext,
	type CommandMiddleware,
	type CommandResult,
	success,
} from '@lushly-dev/afd-core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { InMemoryIdempotencyStore } from './idempotency-store.js';
import { defineCommand } from './schema.js';
import { createSharedHttpRuntime } from './server.js';
import type { McpHandlerOptions } from './server-types.js';

const LEASE_MS = 1_000;
const TTL_MS = 100_000;
const KEY = 'order-1';
const ALICE = { kind: 'human' as const, id: 'alice' };
const BOB = { kind: 'human' as const, id: 'bob' };

const disposers: Array<() => void> = [];
afterEach(() => {
	vi.useRealTimers();
	for (const dispose of disposers.splice(0)) dispose();
});

const entry = (command: string) => ({ command, input: {} });
const batch = (commands: string[], timeout?: number): BatchRequest => ({
	commands: commands.map(entry),
	options: { atomic: true, ...(timeout !== undefined && { timeout }) },
});
const ROLLS_BACK = batch(['credit-add', 'always-fail']);

interface HostOptions {
	keyed?: boolean;
	store?: InMemoryIdempotencyStore;
	middleware?: McpHandlerOptions['middleware'];
	/** Runs inside the named command's handler, before it answers. */
	during?: Record<string, (context: CommandContext) => unknown>;
}

function host({ keyed = true, store, middleware = [], during = {} }: HostOptions = {}) {
	let now = 1_000_000;
	const ran: string[] = [];
	const errors: string[] = [];
	const command = (name: string, answer: () => CommandResult) =>
		defineCommand({
			name,
			description: `Runs ${name}`,
			mutation: true,
			...(keyed && { idempotency: 'keyed' as const }),
			expose: { mcp: true },
			input: z.object({}),
			handler: async (_input, context) => {
				ran.push(name);
				await during[name]?.(context as CommandContext);
				return answer() as CommandResult<object>;
			},
		});
	const server = createSharedHttpRuntime({
		name: 'orders',
		version: '1.0.0',
		clock: { now: () => now },
		onError: (error) => errors.push(error.message),
		middleware,
		idempotency: { ttlMs: TTL_MS, leaseMs: LEASE_MS, ...(store && { store }) },
		commands: [
			command('credit-add', () => success({}, { undoCommand: 'credit-remove', undoArgs: {} })),
			command('credit-remove', () => success({})),
			command('note-write', () => success({})),
			command('always-fail', () => ({
				success: false,
				error: { code: 'CONFLICT', message: 'No', suggestion: 'Fix it' },
			})),
		],
	});
	disposers.push(() => server.dispose());
	return {
		ran,
		errors,
		server,
		advance: (ms: number) => {
			now += ms;
		},
		send: (request: BatchRequest, context: CommandContext = {}) =>
			server.engine.executeBatch(request, { idempotencyKey: KEY, ...context }),
	};
}

/** A promise and the function that settles it. */
function gate() {
	let open = () => {};
	const opened = new Promise<void>((resolve) => {
		open = resolve;
	});
	return { open: () => open(), opened };
}

describe('a repeat of a batch whose rollback began', () => {
	it('is refused after an undo that timed out', async () => {
		vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
		const h = host({ during: { 'credit-remove': () => vi.advanceTimersByTimeAsync(50) } });
		const first = await h.send(batch(['credit-add', 'always-fail'], 50));
		expect(first.summary).toMatchObject({ rolledBack: 0, notRolledBack: ['cmd-0'] });
		h.ran.length = 0;
		const second = await h.send(batch(['credit-add', 'always-fail'], 50));
		expect(second.error?.details?.reason).toBe('rolled-back');
		expect(second.results).toEqual([]);
		expect(h.ran).toEqual([]);
	});

	it('does not call a handler that keeps its own keys again', async () => {
		const h = host({ keyed: false });
		await h.send(ROLLS_BACK);
		h.ran.length = 0;
		expect((await h.send(ROLLS_BACK)).error?.code).toBe('IDEMPOTENCY_KEY_REUSED');
		expect(h.ran).toEqual([]);
	});

	it('stays refused after ttlMs, while the last entry’s record still answers', async () => {
		const h: ReturnType<typeof host> = host({
			during: { 'credit-add': () => h.advance(TTL_MS / 2) },
		});
		await h.send(ROLLS_BACK);
		h.ran.length = 0;
		h.advance(TTL_MS * 0.75);
		expect((await h.send(ROLLS_BACK)).error?.details?.reason).toBe('rolled-back');
		expect(h.ran).toEqual([]);
	});
});

describe('a repeat of a batch still running', () => {
	it('sent during the last entry gets IDEMPOTENCY_IN_PROGRESS and undoes nothing', async () => {
		const reached = gate();
		const finish = gate();
		const h = host({
			during: {
				'note-write': () => {
					reached.open();
					return finish.opened;
				},
			},
		});
		const request = batch(['credit-add', 'note-write']);
		const running = h.send(request);
		await reached.opened;
		const repeat = await h.send(request);
		expect(repeat.error).toMatchObject({ code: 'IDEMPOTENCY_IN_PROGRESS', retryable: true });
		expect(repeat.results).toEqual([]);
		finish.open();
		expect((await running).success).toBe(true);
		expect(h.ran).toEqual(['credit-add', 'note-write']);
		// The first batch succeeded, so its key answers from the entries' records again.
		expect((await h.send(request)).success).toBe(true);
		expect(h.ran).toEqual(['credit-add', 'note-write']);
	});

	it('gets OUTCOME_UNKNOWN once the batch timeout and the lease are over', async () => {
		const reached = gate();
		const finish = gate();
		const h = host({
			during: {
				'note-write': () => {
					reached.open();
					return finish.opened;
				},
			},
		});
		const request = batch(['note-write'], 60_000);
		const running = h.send(request);
		await reached.opened;
		h.advance(60_000 + LEASE_MS);
		expect((await h.send(request)).error?.code).toBe('IDEMPOTENCY_IN_PROGRESS');
		h.advance(1);
		expect((await h.send(request)).error?.code).toBe('OUTCOME_UNKNOWN');
		finish.open();
		await running;
		expect(h.ran).toEqual(['note-write']);
	});
});

describe('a store that fails', () => {
	const failing = (method: 'reserve' | 'complete' | 'release') => {
		const store = new InMemoryIdempotencyStore();
		const real = store[method].bind(store) as (...args: unknown[]) => unknown;
		vi.spyOn(store, method).mockImplementation(((scope: string, ...rest: unknown[]) => {
			if (scope.includes(':atomic"')) throw new Error(`${method} failed`);
			return real(scope, ...rest);
		}) as never);
		return store;
	};

	it('to reserve the key runs nothing and tells only the host why', async () => {
		const h = host({ store: failing('reserve') });
		const result = await h.send(ROLLS_BACK);
		expect(result.error).toMatchObject({ code: 'INTERNAL_ERROR', retryable: true });
		expect(JSON.stringify(result)).not.toContain('reserve failed');
		expect(h.errors).toEqual(['reserve failed']);
		expect(h.ran).toEqual([]);
	});

	it.each([
		['complete', ROLLS_BACK],
		['release', batch(['note-write'])],
	] as const)('to %s the guard still refuses the repeat', async (method, request) => {
		const h = host({ store: failing(method) });
		await h.send(request);
		expect(h.errors).toEqual([`${method} failed`]);
		h.ran.length = 0;
		expect((await h.send(request)).error?.code).toBe('IDEMPOTENCY_IN_PROGRESS');
		h.advance(LEASE_MS + 1);
		expect((await h.send(request)).error?.code).toBe('OUTCOME_UNKNOWN');
		expect(h.ran).toEqual([]);
	});

	it('to answer before the batch’s deadline runs nothing and gives a late key back', async () => {
		vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
		const store = new InMemoryIdempotencyStore();
		const real = store.reserve.bind(store);
		const late = gate();
		vi.spyOn(store, 'reserve').mockImplementationOnce((async (...args: Parameters<typeof real>) => {
			await late.opened;
			return real(...args);
		}) as never);
		const released = vi.spyOn(store, 'release');
		const h = host({ store });
		const pending = h.send(batch(['note-write'], 50));
		await vi.advanceTimersByTimeAsync(50);
		expect((await pending).error?.code).toBe('BATCH_TIMEOUT');
		expect(h.ran).toEqual([]);
		late.open();
		await vi.waitFor(() => expect(released).toHaveBeenCalledOnce());
		expect((await h.send(batch(['note-write'], 50))).success).toBe(true);
	});
});

describe('a store that never answers a settlement', () => {
	it.each([
		['complete', ROLLS_BACK],
		['release', batch(['note-write'])],
	] as const)('to %s does not hold the batch past its deadline', async (method, request) => {
		vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
		const store = new InMemoryIdempotencyStore();
		const real = store[method].bind(store) as (...args: unknown[]) => unknown;
		const asked = gate();
		vi.spyOn(store, method).mockImplementation(((scope: string, ...rest: unknown[]) => {
			if (!scope.includes(':atomic"')) return real(scope, ...rest);
			asked.open();
			return new Promise(() => {});
		}) as never);
		const h = host({ store });
		const timed: BatchRequest = { ...request, options: { atomic: true, timeout: 50 } };
		const pending = h.send(timed);
		await asked.opened;
		await vi.advanceTimersByTimeAsync(50);
		// The result the batch reached before its deadline stands.
		expect((await pending).success).toBe(method === 'release');
		expect((await h.send(timed)).error?.code).toBe('IDEMPOTENCY_IN_PROGRESS');
	});
});

describe('whose batch a key refuses', () => {
	/** Names the caller only from middleware, from a value the engine does not read. */
	const auth: CommandMiddleware = async (_name, _input, context, next) => {
		context.actor = context.user === 'alice' ? ALICE : BOB;
		return next();
	};

	it('keeps callers the context names apart', async () => {
		const h = host();
		await h.send(ROLLS_BACK, { actor: ALICE });
		expect((await h.send(ROLLS_BACK, { actor: BOB })).error?.code).toBe('CONFLICT');
		expect((await h.send(ROLLS_BACK, { actor: ALICE })).error?.details?.reason).toBe('rolled-back');
	});

	it('refuses no caller whom only middleware names, while or after another’s batch runs', async () => {
		let whileRunning: Promise<unknown> | undefined;
		const h: ReturnType<typeof host> = host({
			middleware: [auth],
			during: {
				'always-fail': () => {
					whileRunning ??= h.send(batch(['note-write']), { user: 'bob' });
					return whileRunning;
				},
			},
		});
		await h.send(ROLLS_BACK, { user: 'alice' });
		expect(await whileRunning).toMatchObject({ success: true });
		expect((await h.send(ROLLS_BACK, { user: 'bob' })).error?.code).toBe('CONFLICT');
	});

	it('refuses no caller middleware names because of one it left unnamed', async () => {
		const some: CommandMiddleware = async (_name, _input, context, next) => {
			if (context.user === 'bob') context.actor = BOB;
			return next();
		};
		const h = host({ middleware: [some] });
		await h.send(ROLLS_BACK);
		expect((await h.send(ROLLS_BACK, { user: 'bob' })).error?.code).toBe('CONFLICT');
		expect((await h.send(ROLLS_BACK)).error?.details?.reason).toBe('rolled-back');
	});

	it.each(['credit-remove', 'always-fail'])(
		'keeps the refusal when middleware runs %s as a service',
		async (serviceCommand) => {
			const service: CommandMiddleware = async (name, _input, context, next) => {
				if (name === serviceCommand) context.actor = { kind: 'service', id: 'ledger' };
				return next();
			};
			const h = host({ middleware: [service] });
			await h.send(ROLLS_BACK, { actor: ALICE });
			h.ran.length = 0;
			expect((await h.send(ROLLS_BACK, { actor: ALICE })).error?.details?.reason).toBe(
				'rolled-back'
			);
			expect(h.ran).toEqual([]);
		}
	);

	it('keeps the refusal when middleware runs a command of its own as someone else', async () => {
		const audit: CommandMiddleware = async (name, _input, context, next) => {
			if (name !== 'note-write') {
				await h.server.engine.executeCommand('note-write', {}, { ...context, actor: BOB });
			}
			return next();
		};
		const h: ReturnType<typeof host> = host({ middleware: [audit] });
		await h.send(ROLLS_BACK, { actor: ALICE });
		expect((await h.send(ROLLS_BACK, { actor: ALICE })).error?.details?.reason).toBe('rolled-back');
	});

	it('starts no handler for a batch cancelled while another caller’s key is given back', async () => {
		const store = new InMemoryIdempotencyStore();
		const cancel = new AbortController();
		const real = store.release.bind(store);
		vi.spyOn(store, 'release').mockImplementationOnce((async (...args: Parameters<typeof real>) => {
			cancel.abort();
			return real(...args);
		}) as never);
		const h = host({ keyed: false, store, middleware: [auth] });
		const result = await h.send(batch(['note-write']), { user: 'alice', signal: cancel.signal });
		expect(result.results[0]?.result.error?.code).toBe('COMMAND_CANCELLED');
		expect(h.ran).toEqual([]);
	});

	it('keeps no refusal when no call got past middleware', async () => {
		const cached: CommandMiddleware = async (name, _input, _context, next) => {
			if (name === 'credit-add') return success({}, { undoCommand: 'credit-remove', undoArgs: {} });
			if (name === 'note-write') return next();
			return {
				success: false,
				error: { code: 'RATE_LIMITED', message: 'Slow down', suggestion: 'Wait' },
			};
		};
		const h = host({ middleware: [cached] });
		expect((await h.send(ROLLS_BACK)).error?.code).toBe('RATE_LIMITED');
		expect((await h.send(batch(['note-write']))).success).toBe(true);
	});

	it('keeps the refusal when a handler runs a command as someone else', async () => {
		const h: ReturnType<typeof host> = host({
			during: {
				'credit-add': (context) =>
					h.server.engine.executeCommand('note-write', {}, { ...context, actor: BOB }),
			},
		});
		await h.send(ROLLS_BACK, { actor: ALICE });
		expect((await h.send(ROLLS_BACK, { actor: ALICE })).error?.details?.reason).toBe('rolled-back');
	});
});
