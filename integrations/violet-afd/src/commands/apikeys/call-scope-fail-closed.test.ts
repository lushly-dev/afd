import { describe, expect, it } from 'vitest';
import { LOCAL_ROOT_SCOPE, isRootScope } from '../call-scope.js';
import { KEY_COMMANDS, ROOT, useKeyHarness } from './keys.test-support.js';

const h = useKeyHarness();

describe('a root-only command with no call scope', () => {
	it.each(KEY_COMMANDS)('%s is refused to a host that sets no scope', async (name) => {
		const result = await h.run(name, { not: 'valid' }, 'none');
		expect(Object.hasOwn(h.context, 'scope')).toBe(false);
		expect(result.error.code).toBe('INSUFFICIENT_SCOPE');
		expect(result.error.message).toContain('did not say who is calling');
		expect(result.error.suggestion).toContain('Violet CLI');
	});

	it('lets the root key and a local host that holds the database through', async () => {
		expect((await h.run('violet-key-list', {}, ROOT)).success).toBe(true);
		expect((await h.run('violet-key-list', {}, LOCAL_ROOT_SCOPE)).success).toBe(true);
		expect(isRootScope(LOCAL_ROOT_SCOPE)).toBe(true);
	});
});
