/**
 * What violet-afd's entry points offer (#1781 step 4): the root and `./commands` hold the commands
 * and their results, never a violet-core value, and `./worker` keeps the names it offered before
 * the re-exports were dropped.
 */
import { describe, expect, it } from 'vitest';
import * as commands from './commands/index.js';
import * as root from './index.js';
import * as worker from './worker.js';

const CORE_SUBPATHS = [
	'',
	'/worker',
	'/engine',
	'/analysis',
	'/types',
	'/css',
	'/keys',
	'/keys/seeds',
	'/webhooks',
	'/neon',
] as const;

/** Every value violet-core's entry points export, by name */
async function coreValues(): Promise<Map<string, Set<unknown>>> {
	const values = new Map<string, Set<unknown>>();
	for (const subpath of CORE_SUBPATHS) {
		const entry: Record<string, unknown> = await import(`@lushly-dev/violet-core${subpath}`);
		for (const [name, value] of Object.entries(entry)) {
			if (!values.has(name)) values.set(name, new Set());
			values.get(name)?.add(value);
		}
	}
	return values;
}

function shared(entry: Record<string, unknown>, core: Map<string, Set<unknown>>): string[] {
	return Object.entries(entry)
		.filter(([name, value]) => core.get(name)?.has(value))
		.map(([name]) => name)
		.sort();
}

describe('violet-afd entry points', () => {
	it('re-export no violet-core value from the root or ./commands, but the result codes', async () => {
		const core = await coreValues();
		expect(shared(root, core)).toEqual(['ErrorCodes']);
		expect(shared(commands, core)).toEqual([]);
	});

	it('keep the bound-scope rules and the root scope on ./worker', () => {
		for (const name of [
			'BOUND_NODE_ID_SEPARATOR',
			'ROOT_SCOPE',
			'boundNodeIdPrefix',
			'boundRootOrInput',
			'formatPathForScope',
			'isVisibleSource',
			'isWebhookInScope',
			'redactNodeForScope',
			'sanitizeResolutionError',
		]) {
			expect(worker, name).toHaveProperty(name);
		}
	});
});
