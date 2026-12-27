/**
 * @fileoverview Finding One-offs, or making it (#5769), apart from its name (`one-offs.ts`) since New needs this only
 * once something is chosen.
 */

import type { LoamKernel, ProjectV1 } from '@lushly-dev/loam-kernel';
import type { CommandResult } from '@lushly-dev/loam-sdk';
import { ONE_OFFS } from './one-offs.js';

export const PURPOSE = 'Small things that belong to no other project, for everybody to see.';

const refused = (code: string, message: string, suggestion: string): CommandResult<never> => ({
	success: false,
	error: { code, message, suggestion },
});
const UNSEEN = refused(
	'ONE_OFFS_UNSEEN',
	`${ONE_OFFS.name} was made in another window, or is closed to you`,
	'Reload the page, or choose another project'
);

/** The project with its slug, made now if there is none; or why the person has none. */
export async function oneOffs(call: LoamKernel['call']): Promise<CommandResult<ProjectV1>> {
	const find = () => call<ProjectV1>('project-get', { project: ONE_OFFS.slug });
	const found = await find();
	if (found.error?.code !== 'PROJECT_NOT_FOUND') return found;
	const made = await call<ProjectV1>('project-create', { ...ONE_OFFS, purpose: PURPOSE });
	if (made.error?.code !== 'PROJECT_SLUG_UNAVAILABLE') return made;
	// A second press made it in the meantime; or another window did, or it is closed to this person.
	const taken = await find();
	return taken.error?.code === 'PROJECT_NOT_FOUND' ? UNSEEN : taken;
}

/**
 * Say in a toast what failed, its code and suggestion, for 30 seconds, as a failed save does (documents specification,
 * 5.5). `call` is the person's own, so nobody after them is told.
 */
export function sayWhy(
	call: LoamKernel['call'],
	what: string,
	error?: CommandResult['error']
): void {
	const code = error?.code ? ` (${error.code})` : '';
	const suggestion = error?.suggestion ? `. ${error.suggestion}` : '';
	void call('toast-show', {
		tone: 'danger',
		durationMs: 30_000,
		message: `${what}: ${error?.message ?? 'it failed'}${code}${suggestion}`.slice(0, 200),
	});
}

/** {@link oneOffs} for New, which puts nothing in one that is archived, or that some of the team cannot open. */
export async function openToAll(call: LoamKernel['call']): Promise<CommandResult<ProjectV1>> {
	const found = await oneOffs(call);
	const { name, status, access } = found.data ?? {};
	return found.success && (status !== 'active' || access?.mode !== 'workspace')
		? refused(
				'ONE_OFFS_CLOSED',
				`${name} is archived, or not open to everybody`,
				'Choose another project, or ask an owner'
			)
		: found;
}
