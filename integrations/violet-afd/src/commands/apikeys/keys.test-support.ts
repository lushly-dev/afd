/**
 * Shared setup for the key command tests: a memory database with a small tree (base, client-a,
 * client-a-web, client-b), a memory key store, and `run` to call a command as a given scope.
 */

import { createMemoryDatabase } from '@lushly-dev/violet-core';
import { beforeAll, beforeEach } from 'vitest';
import { initializeCore } from '../../index.js';
import type { CommandResult } from '../../types/command-result.js';
import type { CallScope } from '../call-scope.js';
import { type CommandContext, registry } from '../registry.js';
import { registerKeyCommands } from './register-store.js';
import { type KeyStore, createMemoryKeyStore } from './store.js';

export const ROOT: CallScope = { key: 'root', node: null, scopes: ['*'] };
export const BOUND: CallScope = {
	key: 'client-a-agent',
	node: 'client-a',
	scopes: ['read', 'write'],
};
export const UNBOUND: CallScope = { key: 'author-agent', scopes: ['read', 'write'] };
/** A key bound to a node cannot be the root key, even with the `*` scope. */
export const BOUND_STAR: CallScope = { key: 'odd', node: 'client-a', scopes: ['*'] };

export const KEY_COMMANDS = [
	'violet-key-create',
	'violet-key-list',
	'violet-key-revoke',
	'violet-key-seed',
	'violet-key-check',
];

export interface KeyHarness {
	/** This test's context: its database and key store, with no scope. */
	readonly context: CommandContext;
	readonly keys: KeyStore;
	/** Run a command as `scope`; `'none'` runs it with no scope on the context at all. */
	// biome-ignore lint/suspicious/noExplicitAny: the tests read loosely typed results
	run(name: string, input: unknown, scope?: CallScope | 'none'): Promise<any>;
}

/** `registry.execute` for a test that builds its own context: a typed result with a loosely typed payload. */
export function execute(
	name: string,
	input: unknown,
	context: CommandContext,
	// biome-ignore lint/suspicious/noExplicitAny: the tests read loosely typed payloads
): Promise<CommandResult<any>> {
	return registry.execute(name, input, context);
}

/** Registers the hooks that give each test a fresh tree and key store. */
export function useKeyHarness(): KeyHarness {
	let context: CommandContext;
	let keys: KeyStore;

	beforeAll(() => {
		initializeCore();
		registerKeyCommands();
	});

	beforeEach(async () => {
		keys = createMemoryKeyStore();
		context = { db: createMemoryDatabase(), keys, actor: 'test' };
		const tree = [
			{ id: 'base', name: 'Base', type: 'shared' },
			{ id: 'client-a', name: 'A', parentId: 'base' },
			{ id: 'client-a-web', name: 'W', parentId: 'client-a' },
			{ id: 'client-b', name: 'B', parentId: 'base' },
		];
		for (const node of tree) await registry.execute('violet-node-create', node, context);
	});

	return {
		get context() {
			return context;
		},
		get keys() {
			return keys;
		},
		async run(name, input, scope = ROOT) {
			const withScope = scope === 'none' ? context : { ...context, scope };
			return await registry.execute(name, input, withScope);
		},
	};
}
