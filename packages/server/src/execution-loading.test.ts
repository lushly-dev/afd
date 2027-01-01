import { success } from '@lushly-dev/afd-core';
import { afterEach, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { createDirectExecutionEngine, createExecutionEngine } from './execution.js';
import { defineCommand } from './schema.js';

const streamLoaded = vi.hoisted(() => vi.fn());
vi.mock('./stream-runner.js', async (original) => {
	streamLoaded();
	return original();
});

afterEach(() => vi.useRealTimers());

function setup() {
	const handler = vi.fn(async () => success('done'));
	const command = defineCommand({
		name: 'work-run',
		description: 'Run a test item',
		input: z.object({}),
		handler,
	});
	const deps = { commandMap: new Map([[command.name, command]]), middleware: [], devMode: false };
	return {
		handler,
		direct: createDirectExecutionEngine(deps),
		server: createExecutionEngine(deps),
	};
}

const steps = [{ command: 'work-run', input: {} }];

it('does not load the stream runner until the first read', async () => {
	const { handler, server } = setup();
	const unread = server.executeStream('work-run', {});
	await unread.return();
	await vi.dynamicImportSettled();
	expect(streamLoaded).not.toHaveBeenCalled();
	expect(handler).not.toHaveBeenCalled();

	const stream = server.executeStream('work-run', {});
	expect((await stream.next()).value).toMatchObject({ type: 'data' });
	expect(streamLoaded).toHaveBeenCalledOnce();
	await stream.return();
});

it.each(['direct', 'server'] as const)(
	'cancels %s work aborted before its runner loads',
	async (host) => {
		const fixture = setup();
		const engine = fixture[host];
		const controller = new AbortController();
		const context = { signal: controller.signal };
		const batch = engine.executeBatch({ commands: steps }, context);
		const pipeline = engine.executePipeline({ steps }, context);
		controller.abort();

		expect((await batch).results[0]?.result.error?.code).toBe('COMMAND_CANCELLED');
		expect((await pipeline).steps[0]?.error?.code).toBe('COMMAND_CANCELLED');
		expect(fixture.handler).not.toHaveBeenCalled();
	}
);

it.each(['direct', 'server'] as const)('counts loading against the %s deadlines', async (host) => {
	vi.useFakeTimers();
	const fixture = setup();
	const engine = fixture[host];
	const batch = engine.executeBatch({ commands: steps, options: { timeout: 10 } });
	const pipeline = engine.executePipeline({ steps, options: { timeoutMs: 10 } });
	vi.advanceTimersByTime(12);

	const result = await batch;
	expect(result.results[0]?.result.error?.code).toBe('BATCH_TIMEOUT');
	expect(result.timing.totalMs).toBe(12);
	expect((await pipeline).steps[0]?.error?.code).toBe('PIPELINE_TIMEOUT');
	expect(fixture.handler).not.toHaveBeenCalled();
});

it('rejects a thrown preflight error without dispatching a command', async () => {
	const { handler, direct, server } = setup();
	const error = new Error('cannot read commands');
	const request = {
		get commands(): typeof steps {
			throw error;
		},
	};
	await expect(direct.executeBatch(request)).rejects.toBe(error);
	// Context setup, unlike runner preflight, can throw synchronously.
	const context = {
		get idempotencyKey(): string {
			throw error;
		},
	};
	expect(() => direct.executeBatch({ commands: steps }, context)).toThrow(error);
	expect(() => server.executeStream('work-run', {}, context)).toThrow(error);
	await expect(server.executePipeline({ steps }, context)).rejects.toBe(error);
	expect(handler).not.toHaveBeenCalled();
});
