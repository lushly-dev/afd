/**
 * @fileoverview What only the connected app that keeps a document may do to it (D263), refused here with that app's name,
 * in the chunk of `connected-sync.ts`. What its tab shows is `late/connected-page.ts` (D270).
 */

import type { CommandResult } from '@lushly-dev/afd-core';
import type { AppsRuntime } from '../apps-runtime.js';
import type { DocumentKit } from '../scope/command-kit.js';

/** The name people know the app of `instance` by, or its id where no app of it is left. */
export const titleOf = (apps: AppsRuntime, instance: string): string =>
	apps.summaries().find((app) => app.instance === instance)?.title ?? instance;

/**
 * What only the app that keeps a document may do to it (D263): Loam's record points there, so a change made here alone
 * would be undone the next time the app is asked. It leaves out the title: that is the app's words, not Loam's.
 */
export function heldRefusal(
	{ kernelFailure }: Pick<DocumentKit, 'kernelFailure'>,
	apps: AppsRuntime,
	instance: string,
	verb: 'Make' | 'Rename' | 'Move' | 'Remove'
): CommandResult<never> {
	const app = titleOf(apps, instance);
	return kernelFailure(
		'DOCUMENT_HELD_BY_APP',
		`${app} keeps its documents itself`,
		`${verb} it in ${app}, and Loam lists it here`
	);
}
