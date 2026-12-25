import { describe, expect, it } from 'vitest';
import { MockAuthAdapter } from './adapters/mock.js';
import { createAuthMutationCommands } from './commands.js';
import { withMockCapabilities } from './mock-capabilities.js';

/** Signs in as a user who has a passkey, and returns what `auth-sign-in` says it did. */
async function reasoningFor(input: Record<string, unknown>): Promise<string | undefined> {
	const adapter = withMockCapabilities(new MockAuthAdapter());
	await adapter.signIn({ method: 'credentials', email: 'ada@example.test' });
	await adapter.passkeys.addPasskey();
	await adapter.signOut();
	const signIn = createAuthMutationCommands(adapter).find(({ name }) => name === 'auth-sign-in');
	const result = await signIn?.handler(input, {});
	expect(result?.success).toBe(true);
	return result?.reasoning;
}

describe('the method auth-sign-in says it used', () => {
	it('names credentials for an email sign-in', async () => {
		expect(await reasoningFor({ method: 'credentials', email: 'ada@example.test' })).toBe(
			'Signed in via credentials as ada@example.test'
		);
	});

	it('names the passkey for a passkey sign-in', async () => {
		expect(await reasoningFor({ method: 'passkey' })).toBe(
			'Signed in via passkey as ada@example.test'
		);
	});
});
