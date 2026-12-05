/**
 * API Key Commands
 *
 * Offline helpers for a deployment's bootstrap root key: `violet-key-seed` generates a key with its
 * seed entry and SQL, and `violet-key-check` checks a VIOLET_API_KEYS_JSON value before it is saved.
 * Neither connects to a database.
 *
 * Store-backed key management for a host that keeps keys (the hosted service):
 * `violet-key-create`, `violet-key-list` and `violet-key-revoke`, registered by
 * `registerKeyCommands()`. Every key command is for the root key only (see call-scope.ts).
 */

import { registry } from '../registry.js';
import { apiKeysCheckCommand } from './check.js';
import { apiKeysCreateCommand } from './create.js';

export * from './keys.js';
export * from './store.js';
export { StoredKeySchema } from './key-shared.js';
export { apiKeysCreateCommand } from './create.js';
export { apiKeysCheckCommand } from './check.js';
export { keyCreateCommand, MAX_KEY_ORIGINS } from './key-create.js';
export { keyListCommand, MAX_KEY_PAGE } from './key-list.js';
export { keyRevokeCommand } from './key-revoke.js';
export { registerKeyCommands } from './register-store.js';

/**
 * Register the offline API key commands
 */
export function registerApiKeyCommands(): void {
	registry.register(apiKeysCreateCommand);
	registry.register(apiKeysCheckCommand);
}
