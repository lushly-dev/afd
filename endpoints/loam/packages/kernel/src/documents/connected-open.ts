/**
 * @fileoverview What a command does with a document that a connected app keeps (D263), in the chunk of `connected-sync.ts`.
 * `document-open` opens that app, in the document's project, since Loam has no tab for it yet. Where the document is still
 * listed and does not open, the refusal's `details.kept` says so, and its address shows the project's documents
 * (`url-sync.ts`). What only the app may do is refused, naming it.
 */

import type { CommandContext, CommandResult } from '@lushly-dev/afd-core';
import type { DocumentRecordV1 } from '@lushly-dev/loam-sdk';
import type { AppsRuntime } from '../apps-runtime.js';
import type { KernelFieldContext } from '../context-fields.js';
import type { LoamKernelErrorCode } from '../errors.js';
import type { DocumentKit } from '../scope/command-kit.js';
import type { ScopeV1 } from '../scope/records.js';
import type { EditorCommandDeps } from './editor-commands.js';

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

export function openHeld(
	{ apps, check, lateScope, scope, viewState }: EditorCommandDeps,
	{ kernelFailure, marked, sameScope, setMain, success }: DocumentKit,
	{ instance, scope: to, source }: DocumentRecordV1,
	context: CommandContext
): CommandResult<{ app: string; scope?: { from: ScopeV1; to: ScopeV1 } }> {
	// Its person may have left while this chunk loaded (#6171), and nothing below waits.
	const left = scope.left?.(context);
	if (left) return left;
	const app = titleOf(apps(), instance);
	if (source?.goneAt !== null)
		return kernelFailure(
			'DOCUMENT_GONE',
			`${app} no longer has this document`,
			`Bring it back in ${app}, or move it to the trash with document-trash`,
			{ details: { kept: true } }
		);
	if (!marked(context) || (context as KernelFieldContext).caller !== undefined)
		return kernelFailure(
			'DOCUMENT_HELD_BY_APP',
			`${app} keeps this document itself, so it opens only on a person's page`,
			`Use ${app}'s own commands, with the id it knows the document by`
		);
	// Before anything moves, so a person whose app is turned off here stays where they are.
	const refused = check.opens({ instance }, to)?.error;
	if (refused)
		return kernelFailure(
			refused.code as LoamKernelErrorCode,
			refused.message,
			refused.suggestion ?? 'Ask the owner of this workspace to turn it on',
			{ details: { ...refused.details, kept: true } }
		);
	const from = scope.active();
	const moved = !sameScope(from, to);
	if (moved) {
		const kept = lateScope.applyScopeChange(to, 'document-open', context);
		if (kept) return kept;
	}
	const opened = apps().open(instance);
	if (!opened.success) return opened as CommandResult<never>;
	if (opened.data?.active !== opened.data?.previous)
		setMain(viewState, { section: null, path: '' });
	scope.note(context.traceId, { mainChanged: 'push' });
	return success(
		{ app: instance, ...(moved ? { scope: { from, to } } : {}) },
		opened.undoCommand && !moved
			? { undoCommand: opened.undoCommand, undoArgs: opened.undoArgs ?? {} }
			: {}
	);
}
