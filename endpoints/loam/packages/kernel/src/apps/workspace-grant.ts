import type { CommandContext } from '@lushly-dev/afd-core';
import { isWorkspaceFolder } from '@lushly-dev/loam-manifest/validate';
import type { KernelFieldContext } from '../context-fields.js';
import type { CatalogCommandV1, MountWarningV1 } from './mounted.js';

/** Discovery omits a writer without its own grant. Never use the server's mutation hint as authority. */
export function workspaceGrant(
	entry: { workspace_folder?: unknown },
	effects: readonly string[] | undefined,
	namedEffects: readonly string[] | undefined,
	warnings: MountWarningV1[]
): { workspaceFolder?: string } | undefined {
	if (!effects?.includes('workspace-write') && !namedEffects?.includes('workspace-write'))
		return {};
	const folder = entry.workspace_folder;
	if (Object.hasOwn(entry, 'workspace_folder') && isWorkspaceFolder(folder))
		return { workspaceFolder: folder };
	warnings.push({
		code: 'MOUNT_WORKSPACE_REFUSED',
		message: 'A workspace writer has no folder grant for this instance.',
		suggestion: 'Ask the deployer to set workspace_folder for this instance.',
	});
	return undefined;
}

/** The shell alone constructs metadata, for inline calls and task starts alike. */
export function mountedCallMeta(
	command: CatalogCommandV1,
	context: CommandContext,
	relayed: boolean,
	transport: string | undefined
) {
	const { scope, caller } = context as KernelFieldContext;
	// A claim the shell makes on every call of a command, `afd-call` too, and on no discovery. A server
	// that declares the field reads it; one that does not drops it (`spec/context-fields.md`). For an
	// `expose.apps`-only command called by another app, also carry `dev.loam/caller` so the hosted relay
	// can check that caller's server-side `calls` grant (phase 5, 7.5; #3836); the relay strips it before
	// forwarding upstream.
	const appCaller =
		relayed &&
		transport === 'http' &&
		context.interface === 'apps' &&
		typeof caller === 'string' &&
		command.expose.apps === true &&
		!command.expose.palette &&
		!command.expose.agent
			? caller
			: undefined;
	const agent = context.interface === 'agent' || context.actor?.kind === 'agent';
	return {
		...(scope ? { 'dev.loam/scope': scope } : {}),
		...(appCaller ? { 'dev.loam/caller': appCaller } : {}),
		...(relayed
			? agent
				? { 'dev.loam/agentRequest': true }
				: {}
			: {
					'dev.loam/callerKind': agent ? 'agent' : 'person',
					...(command.workspaceFolder
						? { 'dev.loam/workspaceFolder': command.workspaceFolder }
						: {}),
				}),
	};
}
