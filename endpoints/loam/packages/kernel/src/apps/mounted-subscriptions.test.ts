/**
 * @fileoverview Unit tests for slot-scoped mounted resource subscriptions (`mounted-subscriptions.ts`,
 * phase 5 specification §9.3 #4861, Decision S3).
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MountResourceSubscribeOptions, MountTransport } from '../types.js';
import {
	createMountedSlotSubscriptions,
	SLOT_MAX_WATCHED_URIS,
	validWatchUri,
} from './mounted-subscriptions.js';

interface RecordedSubscribe {
	uris: string[];
	options: MountResourceSubscribeOptions;
	closed: boolean;
}

function fakeTransport(
	behavior: {
		ack?: (uris: readonly string[], meta?: Record<string, unknown>) => string[];
		fail?: () => Error | undefined;
	} = {}
) {
	const opens: RecordedSubscribe[] = [];
	const transport: MountTransport = {
		connect: async () => ({ protocolVersion: '2026-07-28', resourcesSubscribe: true }),
		listTools: async () => [],
		callTool: async () => ({ content: [] }),
		close: async () => {},
		async subscribeResources(uris, options) {
			const err = behavior.fail?.();
			if (err) throw err;
			const acknowledged = behavior.ack ? behavior.ack(uris, options.meta) : [...uris];
			const rec: RecordedSubscribe = { uris: [...uris], options, closed: false };
			opens.push(rec);
			return {
				acknowledged,
				async close() {
					rec.closed = true;
				},
			};
		},
	};
	return { transport, opens };
}

afterEach(() => {
	vi.useRealTimers();
});

describe('mounted-subscriptions (#4861 Step 2a)', () => {
	it('validates watch URIs and rejects skill:// (case-insensitively) and malformed strings', () => {
		expect(validWatchUri('doc://canvas/1')).toBe(true);
		expect(validWatchUri('ui://app/main')).toBe(true);
		expect(validWatchUri('skill://app/SKILL.md')).toBe(false);
		expect(validWatchUri('SKILL://app/SKILL.md')).toBe(false);
		expect(validWatchUri('SkIlL://app/SKILL.md')).toBe(false);
		expect(validWatchUri('')).toBe(false);
		expect(validWatchUri('no-scheme')).toBe(false);
		expect(validWatchUri('doc://has space/1')).toBe(false);
		expect(validWatchUri('doc://has\nnewline')).toBe(false);
		expect(validWatchUri('doc://has\u00a0nbsp')).toBe(false);
		expect(validWatchUri('doc://has\u0085c1ctrl')).toBe(false);
		expect(validWatchUri(`doc://${'a'.repeat(1025)}`)).toBe(false);
	});

	it('#5639: carries what a declaring engine is told, read again on each open, and opens nothing while it cannot be read', async () => {
		const scope = { workspace: 'personal' };
		const { transport, opens } = fakeTransport();
		const account = { 'dev.loam/account': { state: 'signed-out' } };
		let fail = true;
		const session = createMountedSlotSubscriptions({
			instance: 'canvas',
			scope,
			relayed: false,
			refusal: () => undefined,
			isReady: () => true,
			supportsSubscribe: () => true,
			getTransport: () => transport,
			live: () => true,
			onNotify: () => {},
			identity: async () => {
				if (fail) throw Object.assign(new Error('disk'), { code: 'MOUNT_ACCOUNT_UNAVAILABLE' });
				return account;
			},
			timing: { debounceMs: 1, coalesceMs: 1 },
		});
		await expect(session.subscribe('doc://a/1')).rejects.toBeDefined();
		expect(opens).toEqual([]);
		fail = false;
		await session.subscribe('doc://a/2');
		expect(opens[0]?.options.meta).toEqual({ 'dev.loam/scope': scope, ...account });
		session.dispose();
	});

	it('#5639: tells the view it may retry when the ID its engine is told cannot be read', async () => {
		const session = createMountedSlotSubscriptions({
			instance: 'canvas',
			scope: { workspace: 'personal' },
			relayed: false,
			refusal: () => undefined,
			isReady: () => true,
			supportsSubscribe: () => true,
			getTransport: () => fakeTransport().transport,
			live: () => true,
			onNotify: () => {},
			identity: () =>
				Promise.reject(Object.assign(new Error('disk'), { code: 'MOUNT_ACCOUNT_UNAVAILABLE' })),
			timing: { debounceMs: 1, coalesceMs: 1 },
		});
		// `details` is what crosses the frame; the error's own mark does not.
		await expect(session.subscribe('doc://a/1')).rejects.toMatchObject({
			code: 'MOUNT_ACCOUNT_UNAVAILABLE',
			retryable: true,
			details: { rpcCode: -32602, retryable: true },
		});
		session.dispose();
	});

	it('debounces burst subscribes into one scope-bound upstream call and refuses omitted cross-project URIs', async () => {
		const scope = { workspace: 'personal', project: 'proj_a' };
		const { transport, opens } = fakeTransport({
			ack: (uris, meta) => {
				const s = meta?.['dev.loam/scope'] as { project?: string } | undefined;
				return uris.filter((uri) => s?.project !== undefined && uri.includes(s.project));
			},
		});
		const notified: number[] = [];
		const session = createMountedSlotSubscriptions({
			instance: 'canvas',
			scope,
			relayed: false,
			refusal: () => undefined,
			isReady: () => true,
			supportsSubscribe: () => true,
			getTransport: () => transport,
			live: () => true,
			onNotify: () => notified.push(Date.now()),
			timing: { debounceMs: 10, coalesceMs: 50 },
		});

		const [ok1, ok2, denied] = await Promise.allSettled([
			session.subscribe('doc://proj_a/1'),
			session.subscribe('doc://proj_a/2'),
			session.subscribe('doc://proj_b/secret'),
		]);

		expect(opens).toHaveLength(1);
		expect(opens[0]?.options.meta).toEqual({ 'dev.loam/scope': scope });
		expect(ok1.status).toBe('fulfilled');
		expect(ok2.status).toBe('fulfilled');
		expect(denied.status).toBe('rejected');
		expect((denied as PromiseRejectedResult).reason).toMatchObject({
			code: 'VIEW_CALL_REFUSED',
			details: { rpcCode: -32602 },
		});

		// Only confirmed URIs trigger wakeups; bursts coalesce into one leading + one trailing wakeup.
		opens[0]?.options.onUpdate('doc://proj_b/secret');
		await Promise.resolve();
		expect(notified).toHaveLength(0);

		opens[0]?.options.onUpdate('doc://proj_a/1');
		opens[0]?.options.onUpdate('doc://proj_a/2');
		opens[0]?.options.onUpdate('doc://proj_a/1');
		await Promise.resolve();
		expect(notified).toHaveLength(1);

		session.dispose();
		expect(opens[0]?.closed).toBe(true);
	});

	it('enforces the 16-URI per-slot cap and closes upstream immediately when the last URI unsubscribes', async () => {
		const { transport, opens } = fakeTransport();
		const session = createMountedSlotSubscriptions({
			instance: 'canvas',
			scope: { workspace: 'personal' },
			relayed: false,
			refusal: () => undefined,
			isReady: () => true,
			supportsSubscribe: () => true,
			getTransport: () => transport,
			live: () => true,
			onNotify: () => {},
			timing: { debounceMs: 0 },
		});

		const batch = Array.from({ length: SLOT_MAX_WATCHED_URIS }, (_, index) =>
			session.subscribe(`doc://item/${index}`)
		);
		await Promise.all(batch);
		expect(opens).toHaveLength(1);

		await expect(session.subscribe('doc://item/overflow')).rejects.toMatchObject({
			code: 'VIEW_CALL_REFUSED',
		});

		// Unsubscribe all 16 in a burst -> upstream closes immediately without opening a replacement stream.
		await Promise.all(
			Array.from({ length: SLOT_MAX_WATCHED_URIS }, (_, index) =>
				session.unsubscribe(`doc://item/${index}`)
			)
		);
		expect(opens[0]?.closed).toBe(true);
		expect(opens).toHaveLength(1);
	});

	it('reconnects on both graceful close and unexpected disconnect, emitting one wakeup after re-acknowledgment', async () => {
		vi.useFakeTimers();
		const { transport, opens } = fakeTransport();
		let wakes = 0;
		const session = createMountedSlotSubscriptions({
			instance: 'canvas',
			scope: { workspace: 'personal' },
			relayed: false,
			refusal: () => undefined,
			isReady: () => true,
			supportsSubscribe: () => true,
			getTransport: () => transport,
			live: () => true,
			onNotify: () => {
				wakes++;
			},
			timing: {
				debounceMs: 0,
				coalesceMs: 10,
				gracefulReconnectMs: 50,
				disconnectReconnectMs: 100,
			},
		});

		const subPromise = session.subscribe('doc://canvas/main');
		await vi.advanceTimersByTimeAsync(1);
		await subPromise;
		expect(opens).toHaveLength(1);
		expect(wakes).toBe(0);

		// Graceful close (e.g. maxStreamLifetimeMs SubscriptionsListenResult) -> reconnects and wakes once.
		opens[0]?.options.onClose({ graceful: true });
		await vi.advanceTimersByTimeAsync(60);
		expect(opens).toHaveLength(2);
		expect(wakes).toBe(1);

		// Unexpected disconnect -> reconnects and wakes once more so the view re-reads.
		opens[1]?.options.onClose({ graceful: false });
		await vi.advanceTimersByTimeAsync(120);
		expect(opens).toHaveLength(3);
		expect(wakes).toBe(2);

		session.dispose();
		expect(opens[2]?.closed).toBe(true);
	});

	it('stops reconnecting when reauthorization is refused after revocation', async () => {
		vi.useFakeTimers();
		let revoked = false;
		const { transport, opens } = fakeTransport({
			fail: () =>
				revoked ? Object.assign(new Error('refused'), { code: 'MOUNT_RESULT_INVALID' }) : undefined,
		});
		let wakes = 0;
		const session = createMountedSlotSubscriptions({
			instance: 'canvas',
			scope: { workspace: 'personal' },
			relayed: false,
			refusal: () => undefined,
			isReady: () => true,
			supportsSubscribe: () => true,
			getTransport: () => transport,
			live: () => true,
			onNotify: () => {
				wakes++;
			},
			timing: { debounceMs: 0, gracefulReconnectMs: 25, disconnectReconnectMs: 25 },
		});

		const p = session.subscribe('doc://canvas/main');
		await vi.advanceTimersByTimeAsync(1);
		await p;
		expect(opens).toHaveLength(1);

		revoked = true;
		opens[0]?.options.onClose({ graceful: true });
		await vi.advanceTimersByTimeAsync(500);
		expect(opens).toHaveLength(1);
		expect(wakes).toBe(0);
		session.dispose();
	});

	it('allows hosted relay subscriptions (Step 2b) and refuses when subscribe is not advertised', async () => {
		const { transport, opens } = fakeTransport();
		const relayed = createMountedSlotSubscriptions({
			instance: 'canvas',
			scope: { workspace: 'personal' },
			relayed: true,
			refusal: () => undefined,
			isReady: () => true,
			supportsSubscribe: () => true,
			getTransport: () => transport,
			live: () => true,
			onNotify: () => {},
			timing: { debounceMs: 0 },
		});
		await expect(relayed.subscribe('doc://a/1')).resolves.toBeUndefined();
		expect(opens).toHaveLength(1);
		expect(opens[0]?.uris).toEqual(['doc://a/1']);
		relayed.dispose();

		const noSub = createMountedSlotSubscriptions({
			instance: 'canvas',
			scope: { workspace: 'personal' },
			relayed: false,
			refusal: () => undefined,
			isReady: () => true,
			supportsSubscribe: () => false,
			getTransport: () => transport,
			live: () => true,
			onNotify: () => {},
		});
		await expect(noSub.subscribe('doc://a/1')).rejects.toMatchObject({
			code: 'VIEW_RESOURCE_UNAVAILABLE',
		});
	});

	it('delivers early updates and schedules reconnect when update + graceful close arrive alongside ack', async () => {
		vi.useFakeTimers();
		let calls = 0;
		const transport: MountTransport = {
			connect: async () => ({ protocolVersion: '2026-07-28', resourcesSubscribe: true }),
			listTools: async () => [],
			callTool: async () => ({ content: [] }),
			close: async () => {},
			async subscribeResources(uris, options) {
				calls++;
				if (calls === 1) {
					options.onUpdate(uris[0] as string);
					options.onClose({ graceful: true });
				}
				return { acknowledged: [...uris], close: async () => {} };
			},
		};
		let wakes = 0;
		const session = createMountedSlotSubscriptions({
			instance: 'canvas',
			scope: { workspace: 'personal' },
			relayed: false,
			refusal: () => undefined,
			isReady: () => true,
			supportsSubscribe: () => true,
			getTransport: () => transport,
			live: () => true,
			onNotify: () => {
				wakes++;
			},
			timing: { debounceMs: 0, coalesceMs: 0, gracefulReconnectMs: 25 },
		});

		const p = session.subscribe('doc://canvas/main');
		await vi.advanceTimersByTimeAsync(1);
		await p;
		expect(wakes).toBe(1);
		expect(calls).toBe(1);

		await vi.advanceTimersByTimeAsync(30);
		expect(calls).toBe(2);
		expect(wakes).toBe(2);
		session.dispose();
	});

	it('never resurrects an unsubscribed URI after a transient replacement failure and retries MOUNT_LIMIT', async () => {
		vi.useFakeTimers();
		let failTransient = false;
		const seenUris: string[][] = [];
		const transport: MountTransport = {
			connect: async () => ({ protocolVersion: '2026-07-28', resourcesSubscribe: true }),
			listTools: async () => [],
			callTool: async () => ({ content: [] }),
			close: async () => {},
			async subscribeResources(uris) {
				seenUris.push([...uris]);
				if (failTransient) {
					failTransient = false;
					throw Object.assign(new Error('capacity full'), { code: 'MOUNT_LIMIT' });
				}
				return { acknowledged: [...uris], close: async () => {} };
			},
		};
		const session = createMountedSlotSubscriptions({
			instance: 'canvas',
			scope: { workspace: 'personal' },
			relayed: false,
			refusal: () => undefined,
			isReady: () => true,
			supportsSubscribe: () => true,
			getTransport: () => transport,
			live: () => true,
			onNotify: () => {},
			timing: { debounceMs: 0, gracefulReconnectMs: 25, disconnectReconnectMs: 25 },
		});

		const p = Promise.all([session.subscribe('doc://a'), session.subscribe('doc://b')]);
		await vi.advanceTimersByTimeAsync(1);
		await p;
		expect(seenUris).toEqual([['doc://a', 'doc://b']]);

		failTransient = true;
		await session.unsubscribe('doc://a');
		await vi.advanceTimersByTimeAsync(1);
		expect(seenUris).toEqual([['doc://a', 'doc://b'], ['doc://b']]);

		await vi.advanceTimersByTimeAsync(30);
		expect(seenUris).toEqual([['doc://a', 'doc://b'], ['doc://b'], ['doc://b']]);
		session.dispose();
	});

	it('coalesces duplicate in-flight subscribe calls without opening a second stream', async () => {
		let release!: () => void;
		let opens = 0;
		const transport: MountTransport = {
			connect: async () => ({ protocolVersion: '2026-07-28', resourcesSubscribe: true }),
			listTools: async () => [],
			callTool: async () => ({ content: [] }),
			close: async () => {},
			async subscribeResources(uris) {
				opens++;
				await new Promise<void>((resolve) => {
					release = resolve;
				});
				return { acknowledged: [...uris], close: async () => {} };
			},
		};
		const session = createMountedSlotSubscriptions({
			instance: 'canvas',
			scope: { workspace: 'personal' },
			relayed: false,
			refusal: () => undefined,
			isReady: () => true,
			supportsSubscribe: () => true,
			getTransport: () => transport,
			live: () => true,
			onNotify: () => {},
			timing: { debounceMs: 0 },
		});

		const p1 = session.subscribe('doc://same');
		await Promise.resolve();
		expect(opens).toBe(1);
		const p2 = session.subscribe('doc://same');
		release();
		await Promise.all([p1, p2]);
		await Promise.resolve();
		expect(opens).toBe(1);
		session.dispose();
	});
});
