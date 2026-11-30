import { describe, expect, it } from 'vitest';
import { initializeCore, registry } from '../index.js';

describe('CommandRegistry mutation metadata', () => {
	it('declares explicit boolean mutation metadata on every registered command', () => {
		initializeCore();
		const listed = registry.list();
		expect(listed.length).toBeGreaterThan(0);

		for (const meta of listed) {
			expect(typeof meta.mutation, `${meta.name} in registry.list()`).toBe('boolean');
			const def = registry.get(meta.name);
			expect(def?.mutation, `${meta.name} in registry.get()`).toBe(meta.mutation);
		}

		for (const mutating of [
			'analyze.snapshot',
			'constraints.set',
			'import.json',
			'import.tree',
			'node.create',
			'node.delete',
			'node.update',
			'specimen.set',
			'token.add',
			'token.copy',
			'token.override',
			'token.remove',
			'token.reset',
			'token.subtract',
			'webhooks.delete',
			'webhooks.register',
			'webhooks.test',
			'webhooks.update',
		]) {
			expect(registry.get(mutating)?.mutation, mutating).toBe(true);
		}

		for (const readOnly of [
			'analyze.health',
			'analyze.violations',
			'apikeys.create',
			'changes.impact',
			'export',
			'export.tree',
			'import.validate',
			'node.list',
			'tokens.resolve',
		]) {
			expect(registry.get(readOnly)?.mutation, readOnly).toBe(false);
		}
	});
});
