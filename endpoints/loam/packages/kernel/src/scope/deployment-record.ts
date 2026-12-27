/**
 * @fileoverview What `workspace-deployment-apply` writes (phase 2 specification, 4.1): a new deployment's entries, over
 * what the workspace store holds of the last one's. A chunk of its own, since most boots find the deployment they know.
 */

import type { WorkspaceAppV1 } from './records.js';
import type { ScopeRuntime } from './runtime.js';
import type { ShellStores } from './stores.js';

/** Keys of a projection entry `workspace-app` keeps; never a location, a credential or a command (D63). */
const KEPT = [
	'app',
	'package',
	'config',
	'prefix',
	'audience',
	'transport',
	'route',
	'projects',
	'space',
	'labels',
	'approvals',
	'views',
	'tasks',
	'trusted',
	'caller_identity',
	'workspace_folder',
	'expose',
	'commands',
	'order',
	'title',
] as const;

/** The overrides without an owner's yes to trusting the app; their no stays (#5633). */
function untrusted(overrides: WorkspaceAppV1['overrides']): WorkspaceAppV1['overrides'] {
	const { trusted, ...rest } = overrides;
	return trusted === false ? overrides : rest;
}

/** The deployment to keep, as the command takes it. */
export interface DeploymentRecordInput {
	generation: string;
	workspace: { name: string };
	entries: ReadonlyArray<
		Partial<Record<(typeof KEPT)[number], unknown>> & { instance: string; app: string }
	>;
}

export async function recordDeployment(
	input: DeploymentRecordInput,
	{
		scope,
		stores,
		at,
		actor,
	}: { scope: ScopeRuntime; stores: ShellStores; at: number; actor: string }
): Promise<{ added: number; changed: number; unlisted: number }> {
	const counts = { added: 0, changed: 0, unlisted: 0 };
	const listed = new Set<string>();
	for (const item of input.entries) {
		listed.add(item.instance);
		const held = scope.workspaceApps.get(item.instance);
		const kept = Object.fromEntries(
			KEPT.flatMap((key) => (item[key] === undefined ? [] : [[key, item[key]]]))
		);
		const record = {
			...kept,
			id: item.instance,
			workspace: scope.workspace.id,
			// An owner's yes was for the server it named then, never for another under the same id (#5633).
			overrides:
				held && !(['app', 'transport', 'route'] as const).every((key) => item[key] === held[key])
					? untrusted(held.overrides)
					: (held?.overrides ?? {}),
			listed: input.generation,
			updatedAt: at,
			updatedBy: actor,
		} as WorkspaceAppV1;
		// Changed when a deployer's key did, compared as JSON, so reordered keys count; and when a
		// record the projection had stopped listing is listed again.
		if (!held) counts.added++;
		else if (
			held.listed === null ||
			JSON.stringify(kept) !==
				JSON.stringify(
					Object.fromEntries(
						KEPT.flatMap((key) => (held[key] === undefined ? [] : [[key, held[key]]]))
					)
				)
		) {
			counts.changed++;
		}
		await stores.putWorkspaceApp(record);
	}
	for (const held of scope.workspaceApps.all()) {
		// Kept, so its table and its documents survive a deployment that drops and restores it (4.1).
		if (listed.has(held.id) || held.listed === null) continue;
		counts.unlisted++;
		await stores.putWorkspaceApp({
			...held,
			overrides: untrusted(held.overrides),
			listed: null,
			updatedAt: at,
			updatedBy: actor,
		});
	}
	const row = await stores.workspace();
	await stores.putWorkspace({
		id: scope.workspace.id,
		name: input.workspace.name,
		generation: input.generation,
		trashDays: row?.trashDays ?? 30,
		organization: null,
		tenant: null,
		createdAt: row?.createdAt ?? at,
		updatedAt: at,
		updatedBy: actor,
	});
	return counts;
}
