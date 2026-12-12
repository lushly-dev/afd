/**
 * The command route's policy (`src/command-policy.ts`) decides every command violet-afd has, and
 * decides it consistently with the command's own metadata. This walks every command either entry
 * registers: the Node entry's (more than the service registers) and the store-backed key commands
 * only the service registers. A new command fails here until it is given scopes or refused.
 */

import { initializeCore, registerKeyCommands, registry } from '@lushly-dev/violet-afd';
import { KNOWN_API_KEY_SCOPES } from '@lushly-dev/violet-core/keys';
import { beforeAll, describe, expect, it } from 'vitest';
import { API_SCOPES } from '../src/api-keys.js';
import { COMMAND_ROUTE_POLICY, commandRoutePolicy } from '../src/command-policy.js';

beforeAll(() => {
	initializeCore();
	registerKeyCommands();
});

const RESOURCE_SCOPES = new Set<string>(Object.values(API_SCOPES));

describe('the command route policy', () => {
	it('decides every registered command', () => {
		const undecided = registry
			.list()
			.map((cmd) => cmd.name)
			.filter((name) => commandRoutePolicy(name) === undefined);
		expect(undecided, 'give each command its scopes or a refusal in src/command-policy.ts').toEqual(
			[],
		);
	});

	it('names no command the registry does not have', () => {
		const registered = new Set(registry.list().map((cmd) => cmd.name));
		expect(Object.keys(COMMAND_ROUTE_POLICY).filter((name) => !registered.has(name))).toEqual([]);
	});

	it('leaves no command open: each needs a scope, the root key, or is refused', () => {
		for (const [name, policy] of Object.entries(COMMAND_ROUTE_POLICY)) {
			if ('scopes' in policy) {
				expect(policy.scopes.length, name).toBeGreaterThan(0);
				for (const scope of policy.scopes) {
					// A resource scope, never a broad one: `read`, `write` or `*` would admit more keys
					expect(RESOURCE_SCOPES.has(scope), `${name}: ${scope}`).toBe(true);
					expect(KNOWN_API_KEY_SCOPES).toContain(scope);
				}
			} else if ('anyOf' in policy) {
				expect(policy.anyOf.length, name).toBeGreaterThan(0);
				for (const option of policy.anyOf) {
					expect(option.length, name).toBeGreaterThan(0);
					for (const scope of option) {
						expect(RESOURCE_SCOPES.has(scope), `${name}: ${scope}`).toBe(true);
						expect(KNOWN_API_KEY_SCOPES).toContain(scope);
					}
				}
			} else if ('refused' in policy) {
				expect(policy.refused.length, name).toBeGreaterThan(20);
			} else {
				expect(policy.root, name).toBe(true);
			}
		}
	});

	it('gives the root key alone exactly the commands the registry keeps for it', () => {
		for (const cmd of registry.list()) {
			const policy = commandRoutePolicy(cmd.name);
			const rootOnly = registry.get(cmd.name)?.access === 'root';
			if (policy && 'refused' in policy) continue;
			expect(policy && 'root' in policy, cmd.name).toBe(rootOnly);
		}
	});

	it('needs a write or approve scope for every command that writes, and only read scopes for the rest', () => {
		for (const cmd of registry.list()) {
			const policy = commandRoutePolicy(cmd.name);
			if (!policy || 'refused' in policy || 'root' in policy) continue;
			expect(cmd.mutation, `${cmd.name} declares whether it writes`).toBeTypeOf('boolean');
			const scopeSets = 'scopes' in policy ? [policy.scopes] : policy.anyOf;
			for (const set of scopeSets) {
				const actions = set.map((scope) => scope.split(':').at(-1));
				if (cmd.mutation) {
					expect(
						actions.some((action) => action === 'write' || action === 'approve'),
						`${cmd.name}: ${set.join(', ')}`,
					).toBe(true);
				} else {
					expect(
						actions.every((action) => action === 'read'),
						cmd.name,
					).toBe(true);
				}
			}
		}
	});

	it('refuses what violet-server refuses over HTTP, and what reaches the host or other addresses', () => {
		for (const name of [
			'violet-system-validate',
			'violet-system-doctor',
			'violet-docs-generate',
			'violet-webhook-test',
			'violet-key-seed',
			// An old name has the rule of the command it now runs (#1781)
			'doctor',
			'validate',
		]) {
			expect(commandRoutePolicy(name), name).toHaveProperty('refused');
		}
	});

	it('needs both node and token writes for a tree import', () => {
		expect(commandRoutePolicy('violet-import-tree')).toEqual({
			scopes: [API_SCOPES.nodesWrite, API_SCOPES.tokensWrite],
		});
	});

	it('does not read inherited object keys as policies', () => {
		expect(commandRoutePolicy('toString')).toBeUndefined();
		expect(commandRoutePolicy('__proto__')).toBeUndefined();
	});
});
