import { MockAuthAdapter } from '@lushly-dev/afd-auth';
import { MemoryJournalSink } from '@lushly-dev/afd-core';
import { MemoryAdapter } from '@lushly-dev/local-db';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createKernel } from './kernel.js';
import { createFixedEnvironment } from './testing.js';

// What `readBoot` reads of the empty shell's `deployment.json` (phase 2 specification, 2.2).
const EMPTY_BOOT = {
	generation: 'empty',
	workspace: { id: 'personal', name: 'Personal' },
	apps: [],
};

import type { KernelOptions } from './types.js';

const mockState = vi.hoisted(() => ({
	attempts: 0,
	onFirstFail: undefined as (() => void) | undefined,
}));

vi.mock('./late/index.js', () => {
	mockState.attempts += 1;
	if (mockState.attempts === 1) mockState.onFirstFail?.();
	throw new Error('The chunk did not load');
});

function options(overrides: Partial<KernelOptions> = {}): KernelOptions {
	return {
		store: new MemoryAdapter(),
		storeKind: 'memory',
		journal: new MemoryJournalSink(),
		auth: new MockAuthAdapter(),
		environment: createFixedEnvironment(),
		host: 'test',
		boot: EMPTY_BOOT,
		...overrides,
	};
}

describe('the late chunk failing to load', () => {
	const reported = vi.fn();
	beforeEach(() => {
		mockState.attempts = 0;
		mockState.onFirstFail = undefined;
		reported.mockReset();
		vi.stubGlobal('reportError', reported);
	});
	afterEach(() => vi.unstubAllGlobals());

	it('leaves the boot commands running, and answers every other name retryably', async () => {
		const kernel = await createKernel(options());
		const late = await kernel.call('layout-set', { sidebar: { open: false } });
		expect(late).toMatchObject({
			success: false,
			error: { code: 'LATE_COMMANDS_UNAVAILABLE', retryable: true },
		});
		expect(kernel.lateFailure).toMatchObject({ code: 'LATE_COMMANDS_UNAVAILABLE' });
		expect(reported).toHaveBeenCalledOnce();
		expect(mockState.attempts).toBe(3);
		expect(await kernel.call('nothing-here')).toMatchObject({
			error: { code: 'LATE_COMMANDS_UNAVAILABLE' },
		});
		expect(await kernel.call('layout-get')).toMatchObject({ success: true });
		expect(await kernel.call('app-list')).toMatchObject({ success: true });
		await kernel.appsReady;
		await kernel.dispose();
	});

	it('#5769: runs no call of one person’s for whoever came after them', async () => {
		const auth = new MockAuthAdapter();
		auth._setUser({ id: 'bea', email: 'bea@example.com' });
		const kernel = await createKernel(options({ auth }));
		const call = kernel.personCall();
		expect((await call('auth-session-get')).success).toBe(true);
		expect(kernel.lateFailure).toBeDefined();
		auth._setUser({ id: 'olu', email: 'olu@example.com' });
		const read = await call('auth-session-get');
		expect(read.error?.code).toBe('LATE_COMMANDS_UNAVAILABLE');
		expect(JSON.stringify(read)).not.toContain('olu');
		expect((await kernel.call('auth-session-get')).success).toBe(true);
		await kernel.dispose();
	});

	it('cancels retry backoff immediately when disposed (#5210)', async () => {
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
		try {
			const kernel = await createKernel(options());
			let markFailed!: () => void;
			const firstFailed = new Promise<void>((resolve) => {
				markFailed = resolve;
			});
			mockState.onFirstFail = () => markFailed();
			const stageB = kernel.startApps();
			await firstFailed;
			for (let tick = 0; tick < 10 && vi.getTimerCount() === 0; tick++) await Promise.resolve();
			expect(mockState.attempts).toBe(1);
			expect(vi.getTimerCount()).toBe(1);
			await kernel.dispose();
			expect(vi.getTimerCount()).toBe(0);
			await stageB;
			await kernel.appsReady;
			expect(mockState.attempts).toBe(1);
			expect(reported).not.toHaveBeenCalled();
		} finally {
			vi.useRealTimers();
		}
	});

	it('refuses the agent interface, whose actor `late/` names, rather than run it unnamed (phase 3, 3.1)', async () => {
		const kernel = await createKernel(options());
		expect(await kernel.agent.call('layout-get')).toMatchObject({
			success: false,
			error: { code: 'LATE_COMMANDS_UNAVAILABLE' },
		});
		await kernel.dispose();
	});

	it('still resolves createKernel when it runs inside it', async () => {
		const kernel = await createKernel(options({ boot: undefined }));
		expect(kernel.lateFailure).toMatchObject({ code: 'LATE_COMMANDS_UNAVAILABLE' });
		expect(await kernel.call('appearance-get')).toMatchObject({ success: true });
		await kernel.dispose();
	});

	it('lists each app of a deployment as failed, and never the shell', async () => {
		const kernel = await createKernel(
			options({
				boot: undefined,
				deployment: {
					deployment_version: 2,
					generation: 'test',
					workspace: { id: 'personal', name: 'Personal' },
					sandbox_origin: null,
					apps: [{ instance: 'hello', app: 'hello', package: 'apps/hello/', order: 10 }],
				} as never,
			})
		);
		const list = await kernel.call<{ apps: Array<{ instance: string; state: string }> }>(
			'app-list'
		);
		expect(list.data?.apps).toMatchObject([{ instance: 'hello', state: 'failed' }]);
		await kernel.dispose();
	});
});
