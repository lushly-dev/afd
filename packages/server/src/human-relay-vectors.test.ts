/**
 * `spec/vectors/human-relay.json`: the relay's pending list (`spec/confirmations.md`, "The
 * pending list"). Each `pending` case is answered over MCP 2026-07-28 HTTP, from a client without
 * URL-mode elicitation, with exactly its `error`; each `invalid` case is an internal error
 * (`-32603`) and runs nothing.
 */

import { success } from '@lushly-dev/afd-core';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { MODERN, postModern, toolResult, useCleanups } from '../../core/test-support/mcp-http.js';
import { expectNoGap, loadVectors } from '../../core/test-support/vectors.js';
import { serveMcp } from '../test-support/mcp-clients.js';
import type { HumanRelay, PendingListOutcome, RelayPending } from './human-relay.js';
import { defineCommand } from './schema.js';

interface PendingCase {
	name: string;
	command: string;
	relay: RelayPending;
	error: Record<string, unknown>;
}

interface InvalidCase {
	name: string;
	relay: RelayPending;
}

const vectors = loadVectors<{
	gaps: Record<string, string>;
	pending: PendingCase[];
	invalid: InvalidCase[];
}>('human-relay');

const cleanups = useCleanups();

async function callWithoutUrlElicitation(
	commandName: string,
	pending: RelayPending
): Promise<{ status: number; json: Record<string, unknown>; runs: number }> {
	let runs = 0;
	const cmd = defineCommand({
		name: commandName,
		description: 'A command only the host confirms',
		mutation: true,
		confirmationMode: 'host-verified',
		expose: { mcp: true },
		input: z.object({ id: z.string().optional() }),
		handler: async () => {
			runs += 1;
			return success({ ran: true });
		},
	});
	const relay: HumanRelay = {
		begin: () => ({
			ok: false,
			error: { code: 'UNEXPECTED', message: 'begin is never asked here' },
		}),
		resume: () => ({ kind: 'invalid' }),
		pendingList: (): PendingListOutcome => ({ kind: 'pending', ...pending }),
	};
	const { url } = await serveMcp(cleanups, {
		name: 'human-relay-vectors',
		version: '1.0.0',
		host: '127.0.0.1',
		commands: [cmd],
		humanRelay: relay,
		toolStrategy: 'individual',
	});
	const res = await postModern(
		url,
		'tools/call',
		{
			name: commandName,
			arguments: {},
			_meta: {
				'io.modelcontextprotocol/protocolVersion': MODERN,
				'io.modelcontextprotocol/clientCapabilities': { elicitation: { form: {} } },
			},
		},
		{ rawParams: true }
	);
	const json = res.body as Record<string, unknown>;
	return { status: res.status, json, runs };
}

function commandResult(response: Record<string, unknown>): Record<string, unknown> {
	const result = response.result as { structuredContent?: unknown };
	return toolResult(result, {
		structured: typeof result.structuredContent === 'object',
	}) as Record<string, unknown>;
}

describe('human-relay.json', () => {
	it('does not list TypeScript as a gap', () => {
		expectNoGap(vectors);
		expect(vectors.pending.length).toBeGreaterThan(0);
		expect(vectors.invalid.length).toBeGreaterThan(0);
	});

	it('refuses each pending case with its exact error', async () => {
		for (const testCase of vectors.pending) {
			const { status, json, runs } = await callWithoutUrlElicitation(
				testCase.command,
				testCase.relay
			);
			expect(status, testCase.name).toBe(200);
			const refused = commandResult(json);
			expect(refused.success, testCase.name).toBe(false);
			expect(refused.error, testCase.name).toEqual(testCase.error);
			expect(runs, testCase.name).toBe(0);
		}
	});

	it('turns each invalid case into an internal error and runs nothing', async () => {
		for (const testCase of vectors.invalid) {
			const { status, json, runs } = await callWithoutUrlElicitation(
				'memory-erase',
				testCase.relay
			);
			expect(status, testCase.name).toBe(200);
			expect((json.error as { code: number }).code, testCase.name).toBe(-32603);
			expect(runs, testCase.name).toBe(0);
		}
	});
});
