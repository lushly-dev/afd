/**
 * @fileoverview When a native or view app's call says its own code answered (`copilot/labels.ts`'s `APP_ANSWERED`, phase
 * 5's 5.3): as its handler runs, never for an app that could not load, whose answer is the kernel's.
 */

import type { CommandContext, CommandResult } from '@lushly-dev/afd-core';
import { describe, expect, it } from 'vitest';
import { APP_ANSWERED } from '../copilot/labels.js';
import { LoamKernelError } from '../errors.js';
import { createFrameHost, type FrameHostOptions } from './handler-frame.js';
import { createNativeHost, type NativeHostOptions } from './native.js';

const ok = { success: true, data: {} } as CommandResult;
const answered = (context: CommandContext) =>
	(context as unknown as Record<symbol, unknown>)[APP_ANSWERED];

describe('a call marked as its app’s own answer', () => {
	for (const loads of [true, false]) {
		it(`is ${loads ? '' : 'not '}a native app’s that ${loads ? 'loads' : 'cannot load'}`, async () => {
			const host = createNativeHost({
				record: { instance: 'memo', app: 'memo' },
				host: {},
				ports: {
					importNative: async () => {
						if (!loads) throw new Error('offline');
						return { sdk: 1, handlers: { 'memo-read': async () => ok } };
					},
				},
				entryUrl: 'https://app.test/native.js',
				config: {},
				granted: new Set(),
				commands: ['memo-read'],
				nestedClient: () => ({ call: async () => ok }),
			} as unknown as NativeHostOptions);
			const context = { scope: { workspace: 'w' } } as CommandContext;
			expect((await host.invoke('memo-read', {}, context)).success).toBe(loads);
			expect(answered(context)).toBe(loads ? true : undefined);
		});

		it(`is ${loads ? '' : 'not '}a view app’s whose frame ${loads ? 'opens' : 'cannot open'}`, async () => {
			const host = createFrameHost({
				record: { instance: 'memo', app: 'memo' },
				host: { isMutation: () => false },
				ports: {
					openHandlerFrame: () => ({
						ready: Promise.resolve(['memo-read']),
						call: async () => ok,
						onRequest() {},
						close() {},
					}),
				},
				config: {},
				granted: new Set(),
				commands: ['memo-read'],
				readHandlersHtml: async () => {
					if (loads) return '<!doctype html>';
					throw new LoamKernelError({
						code: 'VIEW_RESOURCE_UNAVAILABLE',
						message: 'x',
						suggestion: 'x',
					});
				},
				visibleToApp: () => true,
				nestedClient: () => ({ call: async () => ok }),
			} as unknown as FrameHostOptions);
			const context = { scope: { workspace: 'w' } } as CommandContext;
			expect((await host.invoke('memo-read', {}, context)).success).toBe(loads);
			expect(answered(context)).toBe(loads ? true : undefined);
			host.dispose();
		});
	}
});
