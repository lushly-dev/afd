/**
 * @fileoverview P7-A4: a worker app's boundary in the kernel (phase 7 specification, 3.3, 3.4, 3.6, 4.7; section 11 of
 * phase 4): the view broker's whole-message limit and visibility rule, a handler host disposed while its worker opens,
 * and a worker the page could not start. Step 6's review found each.
 */

import type { CommandContext, CommandResult } from '@lushly-dev/afd-core';
import type { ManifestV5 } from '@lushly-dev/loam-manifest';
import { MemoryAdapter } from '@lushly-dev/local-db';
import { describe, expect, it } from 'vitest';
import { createArtifactStore } from '../builder/preview.js';
import { type KernelLimits, LIMIT_DEFAULTS } from '../limits.js';
import type { HandlerFrame } from '../types.js';
import { createFrameHost, type FrameHostOptions } from './handler-frame.js';
import type { AppRecord } from './operations.js';
import { createWorkerLog, createWorkerViewBroker } from './worker.js';

const ok = { success: true, data: {} } as CommandResult;

const manifest = {
	manifest_version: 5,
	plugin: { id: 'probe', title: 'Probe', version: '0.1.0', kind: 'view', domains: ['probe'] },
	view: { runtime: 'worker', handlers: 'dist/handlers.js' },
	commands: [
		{ name: 'probe-shown', description: 'x', input_schema: { type: 'object' } },
		{
			name: 'probe-hidden',
			description: 'x',
			input_schema: { type: 'object' },
			tool_meta: { ui: { visibility: ['model'] } },
		},
	],
} as unknown as ManifestV5;

const limitsOf = (values: Partial<typeof LIMIT_DEFAULTS>): KernelLimits =>
	({ values: () => ({ ...LIMIT_DEFAULTS, ...values }) }) as unknown as KernelLimits;

describe("P7-A4: a worker view's broker", () => {
	const brokerOver = (limits?: KernelLimits) => {
		const calls: string[] = [];
		const broker = createWorkerViewBroker({
			sandboxOrigin: 'https://sandbox.loam.test',
			call: (async (name: string) => {
				calls.push(name);
				return ok;
			}) as never,
			readResource: async () => '',
			log: createWorkerLog({ now: () => 0, keep: () => false }),
			manifest,
			limits,
		});
		return { broker, calls };
	};

	it('P7-A4: refuses an own command its manifest keeps from the app, as a view frame’s broker does', async () => {
		const { broker, calls } = brokerOver();
		expect((await broker.call('hidden', {})).error).toMatchObject({
			code: 'VIEW_CALL_REFUSED',
			suggestion: expect.stringContaining('visibility'),
		});
		expect((await broker.call('shown', {})).success).toBe(true);
		expect(calls).toEqual(['shown']);
	});

	it('P7-A4: holds the whole message the frame sent to messageBytes, not only its input', async () => {
		const { broker, calls } = brokerOver(limitsOf({ messageBytes: 200 }));
		const message = { id: 1, call: { name: 'shown', input: {} }, pad: 'x'.repeat(400) };
		expect((await broker.call('shown', {}, {}, message)).error).toMatchObject({
			code: 'INPUT_TOO_LARGE',
		});
		expect(calls).toEqual([]);
	});
});

describe("P7-A4: a worker app's handler host", () => {
	const frameOf = (ready: Promise<string[]>, closed: string[]): HandlerFrame => ({
		ready,
		call: async () => ok,
		onRequest() {},
		close() {
			closed.push('closed');
		},
	});
	const hostOver = (
		open: FrameHostOptions['open'],
		record: Partial<AppRecord> = { instance: 'probe', app: 'probe' }
	) =>
		createFrameHost({
			record,
			host: { isMutation: () => false },
			ports: {},
			config: {},
			granted: new Set(),
			commands: ['probe-shown'],
			readHandlersHtml: async () => '',
			visibleToApp: () => true,
			nestedClient: () => ({ call: async () => ok }),
			open,
			handlerName: (name: string) => name.replace(/^probe-/, ''),
		} as unknown as FrameHostOptions);
	const context = { scope: { workspace: 'w' } } as CommandContext;

	it('P7-A4: closes a worker that finishes opening after the host was disposed, and runs nothing in it', async () => {
		const closed: string[] = [];
		let calls = 0;
		let opened!: (frame: HandlerFrame) => void;
		const host = hostOver(
			() =>
				new Promise<HandlerFrame>((resolve) => {
					opened = resolve;
				})
		);
		const running = host.invoke('probe-shown', {}, context);
		await Promise.resolve();
		host.dispose();
		opened({
			...frameOf(Promise.resolve(['shown']), closed),
			call: async () => {
				calls += 1;
				return ok;
			},
		});
		expect((await running).error?.code).toBe('APP_NOT_READY');
		expect(closed).toEqual(['closed']);
		expect(calls).toBe(0);
	});

	it('P7-A4: a worker the page could not start fails the app with APP_WORKER_UNAVAILABLE, not a timeout', async () => {
		const record = { instance: 'probe', app: 'probe', state: 'ready' } as Partial<AppRecord>;
		const unavailable = Object.assign(new Error('no worker'), { code: 'APP_WORKER_UNAVAILABLE' });
		const host = hostOver(async () => frameOf(Promise.reject(unavailable), []), record);
		const result = await host.invoke('probe-shown', {}, context);
		expect(result.error).toMatchObject({
			code: 'APP_WORKER_UNAVAILABLE',
			suggestion: expect.stringContaining('desktop'),
		});
		expect(record.state).toBe('failed');
	});
});

describe("P7-A4: a preview's store", () => {
	it('P7-A4: two writes at once never both pass the quota on one reading', async () => {
		const adapter = new MemoryAdapter();
		const store = createArtifactStore({
			adapter,
			workspace: 'personal',
			artifact: 'art_aaaaaaaaaaaaaaaaaaaa',
			person: 'ada',
			copy: 'preview',
			scope: { workspace: 'personal' },
			now: () => 0,
			limits: limitsOf({ storeBytes: 300 }),
		});
		const value = 'x'.repeat(200);
		const settled = await Promise.allSettled([store.put('a', value), store.put('b', value)]);
		expect(settled.map((each) => each.status).sort()).toEqual(['fulfilled', 'rejected']);
		expect((await store.list()).map((row) => row.key)).toHaveLength(1);
	});
});
