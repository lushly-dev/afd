/**
 * @fileoverview Regression test for Mail F8c finding ID 26: calling `task-start` on an internal /
 * boot-only command (e.g. `task-settle`) returns `COMMAND_NOT_FOUND` (not `HOST_LOAM_TASK_NOT_SUPPORTED`).
 */

import { MockAuthAdapter } from '@lushly-dev/afd-auth';
import { MemoryJournalSink } from '@lushly-dev/afd-core';
import type { ProjectionV5 } from '@lushly-dev/loam-manifest';
import { MemoryAdapter } from '@lushly-dev/local-db';
import { afterEach, describe, expect, it } from 'vitest';
import { createKernel } from '../kernel.js';
import { createFixedEnvironment } from '../testing.js';
import type { KernelPorts } from '../types.js';

const disposers: Array<() => Promise<void>> = [];
afterEach(async () => {
	while (disposers.length > 0) await disposers.pop()?.();
});

describe('F8c ID 26: task-start rejects INTERNAL_COMMANDS with COMMAND_NOT_FOUND', () => {
	it('returns COMMAND_NOT_FOUND for task-settle and app-call-refuse instead of HOST_LOAM_TASK_NOT_SUPPORTED', async () => {
		const deployment: ProjectionV5 = {
			deployment_version: 5,
			generation: 'id26-test',
			workspace: { id: 'personal', name: 'Personal' },
			sandbox_origin: null,
			identity: { mode: 'local' },
			host: { kind: 'desktop' },
			apps: [],
		};

		const ports: KernelPorts = {
			baseUrl: 'http://loam.test/',
			async fetchJson() {
				throw new Error('unused');
			},
			async fetchText() {
				throw new Error('unused');
			},
			async importNative() {
				throw new Error('unused');
			},
			openHandlerFrame() {
				throw new Error('unused');
			},
			async mountTransport() {
				throw new Error('unused');
			},
		};

		const kernel = await createKernel({
			store: new MemoryAdapter(),
			storeKind: 'memory',
			journal: new MemoryJournalSink(),
			auth: new MockAuthAdapter(),
			environment: createFixedEnvironment(),
			host: 'desktop',
			deployment,
			ports,
		});
		disposers.push(() => kernel.dispose());
		await kernel.call('auth-sign-in', {
			method: 'credentials',
			email: 'ada@example.com',
			password: 'dev',
		});
		await kernel.startInstances();

		for (const cmd of ['task-settle', 'app-call-refuse']) {
			const res = await kernel.call('task-start', { command: cmd, input: {} });
			expect(res.success, cmd).toBe(false);
			expect(res.error?.code, cmd).toBe('COMMAND_NOT_FOUND');
		}
	});
});
