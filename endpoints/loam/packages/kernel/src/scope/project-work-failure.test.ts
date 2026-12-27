/**
 * `project-work-list` chunk loading (#5769, moved out of `late-settings` in #6126): when its own
 * definition chunk fails to load in stage B, person and agent calls fail with
 * `LATE_COMMANDS_UNAVAILABLE`; a transient load failure recovers via `loadChunk` retry so the
 * command is listed and callable for both.
 */

import { MockAuthAdapter } from '@lushly-dev/afd-auth';
import { MemoryJournalSink } from '@lushly-dev/afd-core';
import { MemoryAdapter } from '@lushly-dev/local-db';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createKernel } from '../kernel.js';
import { createFixedEnvironment } from '../testing.js';
import type { ProjectWorkListV1 } from './project-work-rows.js';

const mockState = vi.hoisted(() => ({
	failRemaining: 0,
	attempts: 0,
}));

vi.mock('./project-work.js', async (importOriginal) => {
	mockState.attempts += 1;
	if (mockState.failRemaining > 0) {
		mockState.failRemaining -= 1;
		throw new Error('The project-work chunk did not load');
	}
	return importOriginal();
});

const emptyBoot = {
	generation: 'empty' as const,
	workspace: { id: 'personal', name: 'Personal' },
	apps: [],
};

describe('project-work-list definition chunk load failure and recovery', () => {
	beforeEach(() => {
		mockState.attempts = 0;
		mockState.failRemaining = 0;
		vi.stubGlobal('reportError', vi.fn());
	});
	afterEach(() => vi.unstubAllGlobals());

	it('refuses person and agent calls when the chunk cannot load, then recovers after a transient failure', async () => {
		// 1. Permanent failure (all 3 loadChunk attempts reject; module stays uncached for the next check).
		mockState.failRemaining = Number.POSITIVE_INFINITY;
		const failed = await createKernel({
			store: new MemoryAdapter(),
			storeKind: 'memory',
			journal: new MemoryJournalSink(),
			auth: new MockAuthAdapter(),
			environment: createFixedEnvironment(),
			host: 'test',
			boot: emptyBoot,
		});
		try {
			const person = await failed.call('project-work-list', {});
			expect(person.success).toBe(false);
			expect(person.error).toMatchObject({ code: 'LATE_COMMANDS_UNAVAILABLE', retryable: true });

			const agent = await failed.agent.call('project-work-list', {});
			expect(agent.success).toBe(false);
			expect(agent.error).toMatchObject({ code: 'LATE_COMMANDS_UNAVAILABLE', retryable: true });

			expect(failed.lateFailure).toMatchObject({ code: 'LATE_COMMANDS_UNAVAILABLE' });
			expect(mockState.attempts).toBe(3);
		} finally {
			await failed.dispose();
		}

		// 2. Transient failure (1 failed attempt, then succeeds on retry; listed and callable for both).
		mockState.attempts = 0;
		mockState.failRemaining = 1;
		const recovered = await createKernel({
			store: new MemoryAdapter(),
			storeKind: 'memory',
			journal: new MemoryJournalSink(),
			auth: new MockAuthAdapter(),
			environment: createFixedEnvironment(),
			host: 'test',
			boot: emptyBoot,
		});
		try {
			const person = await recovered.call<ProjectWorkListV1>('project-work-list', {});
			expect(person.success).toBe(true);
			expect(person.data).toMatchObject({ projects: [], total: 0 });
			expect(recovered.lateFailure).toBeUndefined();
			expect(mockState.attempts).toBe(2);

			expect(recovered.listCommands().some((c) => c.name === 'project-work-list')).toBe(true);
			expect(recovered.agent.listCommands().some((c) => c.name === 'project-work-list')).toBe(true);

			const agent = await recovered.agent.call<ProjectWorkListV1>('project-work-list', {});
			expect(agent.success).toBe(true);
			expect(agent.data).toMatchObject({ projects: [], total: 0 });
		} finally {
			await recovered.dispose();
		}
	});
});
