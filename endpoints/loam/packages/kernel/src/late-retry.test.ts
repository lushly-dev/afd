/**
 * Transient Stage B chunk load recovery (#5210): when the late chunk, one of its sub-chunks
 * (`late-identity`, `late-hosted`), or `apps` fails transiently, `loadChunk` retries a bounded number
 * of times and completes Stage B with no `lateFailure` or `runtimeUnavailable` fallback.
 */

import { MockAuthAdapter } from '@lushly-dev/afd-auth';
import { MemoryJournalSink } from '@lushly-dev/afd-core';
import { type BootProjectionV2, readBoot } from '@lushly-dev/loam-manifest';
import { MemoryAdapter } from '@lushly-dev/local-db';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createKernel } from './kernel.js';
import {
	createFixedEnvironment,
	createFixturePorts,
	PROBE_MANIFEST,
	probeDefinition,
	probeDeployment,
} from './testing.js';

const mockState = vi.hoisted(() => ({
	lateFailRemaining: 2,
	lateAttempts: 0,
	identityFailRemaining: 1,
	identityAttempts: 0,
	appsFailRemaining: 1,
	appsAttempts: 0,
	hostedFailRemaining: 1,
	hostedAttempts: 0,
}));

vi.mock('./late/index.js', async (importOriginal) => {
	mockState.lateAttempts += 1;
	if (mockState.lateFailRemaining > 0) {
		mockState.lateFailRemaining -= 1;
		throw new Error('Transient late chunk failure');
	}
	return importOriginal();
});

vi.mock('./identity/session-settle.js', async (importOriginal) => {
	mockState.identityAttempts += 1;
	if (mockState.identityFailRemaining > 0) {
		mockState.identityFailRemaining -= 1;
		throw new Error('Transient late-identity chunk failure');
	}
	return importOriginal();
});

vi.mock('./apps/index.js', async (importOriginal) => {
	mockState.appsAttempts += 1;
	if (mockState.appsFailRemaining > 0) {
		mockState.appsFailRemaining -= 1;
		throw new Error('Transient apps chunk failure');
	}
	return importOriginal();
});

vi.mock('./identity/hosted.js', async (importOriginal) => {
	mockState.hostedAttempts += 1;
	if (mockState.hostedFailRemaining > 0) {
		mockState.hostedFailRemaining -= 1;
		throw new Error('Transient late-hosted chunk failure');
	}
	return importOriginal();
});

const probeBoot = readBoot(probeDeployment()) as BootProjectionV2;

describe('transient Stage B chunk retry recovery (#5210)', () => {
	const reported = vi.fn();
	beforeEach(() => {
		reported.mockReset();
		vi.stubGlobal('reportError', reported);
	});
	afterEach(() => vi.unstubAllGlobals());

	it('recovers when late, late-identity, and apps chunks fail transiently before succeeding', async () => {
		const kernel = await createKernel({
			store: new MemoryAdapter(),
			storeKind: 'memory',
			journal: new MemoryJournalSink(),
			auth: new MockAuthAdapter(),
			environment: createFixedEnvironment(),
			host: 'test',
			boot: probeBoot,
			appsLoader: async () => ({
				deployment: probeDeployment(),
				ports: createFixturePorts({
					'apps/probe/': { manifest: PROBE_MANIFEST, definition: probeDefinition() },
				}),
			}),
		});
		const result = await kernel.call('layout-set', { sidebar: { open: false } });
		expect(result).toMatchObject({ success: true });
		expect(kernel.lateFailure).toBeUndefined();
		const listed = await kernel.call<{ apps: Array<{ instance: string; state: string }> }>(
			'app-list'
		);
		expect(listed.data?.apps).toMatchObject([{ instance: 'probe', state: 'ready' }]);
		expect(reported).not.toHaveBeenCalled();
		expect(mockState.lateAttempts).toBe(3);
		expect(mockState.identityAttempts).toBe(2);
		expect(mockState.appsAttempts).toBe(2);
		await kernel.appsReady;
		await kernel.dispose();
	});

	it('recovers when late-hosted fails transiently on a hosted provider boot', async () => {
		const kernel = await createKernel({
			store: new MemoryAdapter(),
			storeKind: 'memory',
			journal: new MemoryJournalSink(),
			auth: new MockAuthAdapter(),
			environment: createFixedEnvironment(),
			host: 'test',
			boot: {
				generation: 'hosted',
				workspace: { id: 'acme', name: 'Acme' },
				apps: [],
				hosted: true,
				identity: {
					mode: 'provider',
					organization: 'acme',
					methods: ['passkey'],
					path: 'api/auth',
				},
			},
			identityPorts: {
				serverCall: (async () => ({ success: true, data: {} })) as never,
			},
		});
		await kernel.startApps();
		await kernel.appsReady;
		expect(kernel.lateFailure).toBeUndefined();
		expect(reported).not.toHaveBeenCalled();
		expect(mockState.hostedAttempts).toBe(2);
		await kernel.dispose();
	});
});
