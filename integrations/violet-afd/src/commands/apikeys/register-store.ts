import { registry } from '../registry.js';
import { keyCreateCommand } from './key-create.js';
import { keyListCommand } from './key-list.js';
import { keyRevokeCommand } from './key-revoke.js';

/**
 * Register the store-backed key commands. They need `CommandContext.keys`, so only a host with a
 * key store registers them; the hosted service does through `initializeWorkerCore`. Safe to call
 * more than once. No Node built-ins, so a worker can import it.
 */
export function registerKeyCommands(): void {
	if (!registry.get(keyCreateCommand.name)) registry.register(keyCreateCommand);
	if (!registry.get(keyListCommand.name)) registry.register(keyListCommand);
	if (!registry.get(keyRevokeCommand.name)) registry.register(keyRevokeCommand);
}
