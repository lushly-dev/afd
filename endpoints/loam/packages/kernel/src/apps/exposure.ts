/**
 * @fileoverview What a mounted app's entry, its manifest and its server's claims come to for one command: whether it
 * changes or deletes something, who is offered it, and whose word decides its result's labels (phase 1 specification,
 * 7.4; phase 5's 5.1). What trusting the app opens to agents beyond this is `trusted-app.ts`'s.
 */

import type { ProjectionAppV1 } from '@lushly-dev/loam-manifest';
import { deriveMutation } from '@lushly-dev/loam-manifest/validate';

/** An entry's `labels` (phase 5 specification, 5.1): `per-part` only when it says so exactly. */
export const labelsOf = (entry: object): 'whole' | 'per-part' =>
	(entry as { labels?: unknown }).labels === 'per-part' ? 'per-part' : 'whole';

type EntryOverride = NonNullable<ProjectionAppV1['commands']>[string];

export interface CommandFlags {
	mutation: boolean;
	destructive: boolean;
	/**
	 * `apps` only from the entry's `commands."<name>".expose.apps` (phase 5 specification, 7.5): the instance entry is a
	 * mounted callee's declaration (D65), and nothing else sets it.
	 */
	expose: { palette: boolean; agent: boolean; apps?: true };
}

/** 7.4's table. A server's claim sets display and defaults, and never widens what a deployer said. */
export function flagsOf(
	reported: { mutation?: boolean; destructive?: boolean },
	manifestEffects: readonly string[] | undefined,
	entry: Pick<ProjectionAppV1, 'expose'>,
	named: EntryOverride | undefined
): CommandFlags {
	const deployerMutation = [manifestEffects, named?.effects].some(
		(effects) => effects !== undefined && deriveMutation(effects)
	);
	const mutation =
		deployerMutation ||
		(reported.mutation ??
			(manifestEffects
				? deriveMutation(manifestEffects)
				: named?.effects
					? deriveMutation(named.effects)
					: true));
	const destructive = reported.destructive === true || named?.destructive === true;
	const apps = (named?.expose as { apps?: unknown } | undefined)?.apps === true;
	const expose = named
		? {
				palette: named.expose?.palette === true,
				agent: named.expose?.agent === true,
				...(apps ? { apps: true as const } : {}),
			}
		: mutation || destructive
			? { palette: false, agent: false }
			: { palette: entry.expose?.palette ?? true, agent: entry.expose?.agent ?? true };
	return { mutation, destructive, expose };
}
