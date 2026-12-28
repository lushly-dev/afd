/**
 * @fileoverview Cross-app document lifecycle calls under `[[calls]].documents` (#882; D82 amendment).
 * Lives in the `apps` chunk so `late`, `late-documents` and `kernel` stay within their post-D115 bundle budgets.
 */

import {
	type CommandContext,
	type CommandMiddleware,
	type CommandResult,
	failure,
} from '@lushly-dev/afd-core';
import { callNotGranted } from '@lushly-dev/afd-core/internal/app-calls';
import type { AnyZodCommandDefinition } from '@lushly-dev/afd-server/define';
import type { DocumentRecordV1, ScopeV1 } from '@lushly-dev/loam-sdk';
import type { CallsV1, DocumentActionV1, DocumentExposeAppsV1 } from '../call-grant.js';
import type { KernelFieldContext } from '../context-fields.js';
import { kernelFailure } from '../errors.js';
import type { AccessActorV1 } from '../scope/access.js';
import { passes, takenBack } from '../scope/passed-checks.js';
import type { AppRecord } from './operations.js';
import type { AppsHost } from './types.js';

/** The six shell document lifecycle mutations reachable by apps under `[[calls]].documents`. */
export const DOCUMENT_ACTION: Readonly<Record<string, DocumentActionV1>> = Object.freeze({
	'document-create': 'create',
	'document-rename': 'rename',
	'document-update': 'update',
	'document-move': 'move',
	'document-trash': 'trash',
	'document-restore': 'restore',
});

/** What the document-call grant rule reads of a registered document type. */
export interface DocumentCalleeV1 {
	id: string;
	app: string;
	instance: string;
	exposeApps?: DocumentExposeAppsV1;
}

/** Whether a document type's `expose.apps` opts in to `action` (fail-closed when omitted or `false`). */
export function documentExposeAllows(
	expose: DocumentExposeAppsV1 | undefined,
	action: DocumentActionV1
): boolean {
	return expose === true || (Array.isArray(expose) && expose.includes(action));
}

/**
 * Whether `caller` may drive `action` on `type` under its grants and `[[calls]].documents` (#882).
 * Pure check (caller/callee liveness and scope checks live in {@link createDocumentCallController}).
 */
export function documentCallGranted(
	type: DocumentCalleeV1 | undefined,
	action: DocumentActionV1,
	caller: string,
	granted: ReadonlySet<string>,
	calls: CallsV1
): boolean {
	return (
		type !== undefined &&
		type.instance !== caller &&
		documentExposeAllows(type.exposeApps, action) &&
		granted.has('calls') &&
		(calls ?? []).some(
			(call) =>
				call.app === type.app &&
				(call.documents ?? []).some((doc) => doc.type === type.id && doc.actions.includes(action))
		)
	);
}

/** Byte-identical to `documents/document-types.ts`'s `documentNotFound()`. */
const documentNotFound = (): CommandResult<never> =>
	kernelFailure(
		'DOCUMENT_NOT_FOUND',
		'No document with that id is available to you',
		'List the documents you can open with document-list'
	);

/** `replayJournal`'s mark, as `journal-redact.ts` has it: imported, it would be one more export of the first page. */
const JOURNAL_REPLAY = Symbol.for('@lushly-dev/afd-server/journal-replay');

/**
 * Whether the app `instance`, off by now, was on for `call`, as only a replay's entry says (#5933). An app's call to
 * another app is asked for its grant before its checks start, so there the entry is read as it is.
 */
const wasOn = (call: CommandContext, instance: string): boolean =>
	passes(call, 'app', instance, false) ||
	(JOURNAL_REPLAY in call && Array.isArray(call.passed) && call.passed.includes(`app:${instance}`));

export interface DocumentCallController {
	actionOf(command: string): DocumentActionV1 | undefined;
	isDocumentActionCommand(command: string): boolean;
	/** Whether `caller` may drive `action` on some type, for `call` when it is asked for one. */
	hasAnyGrant(
		caller: string,
		action: DocumentActionV1,
		project?: string,
		call?: CommandContext
	): boolean;
	/** Whether `instance` is off, or held out by its gate, by what `call`'s entry says of it in a replay (#5933). */
	isDisabled(instance: string, call?: CommandContext): boolean;
	admitsCall(caller: string, command: string, scope: ScopeV1 | undefined, input: unknown): boolean;
	allowed(
		caller: string,
		command: string,
		scope: ScopeV1,
		input?: unknown,
		call?: CommandContext
	): boolean;
	inactivePrompt(
		command: string,
		context: CommandContext,
		isActive: (instance: string) => Promise<boolean>
	): Promise<{ title: string; prompt: string; danger: boolean; instance: string } | undefined>;
	gate: CommandMiddleware;
	wrapCommands(given: readonly AnyZodCommandDefinition[]): AnyZodCommandDefinition[];
}

export function createDocumentCallController(deps: {
	records: ReadonlyMap<string, AppRecord>;
	host: AppsHost;
}): DocumentCallController {
	const { records, host } = deps;

	const isDisabled = (instance: string, call?: CommandContext): boolean =>
		(host.scope.workspaceApps.get(instance)?.overrides.enabled === false &&
			!(call && wasOn(call, instance))) ||
		host.gate?.gated(instance) === true;

	const actionOf = (command: string): DocumentActionV1 | undefined =>
		Object.hasOwn(DOCUMENT_ACTION, command) ? DOCUMENT_ACTION[command] : undefined;

	/** Live registered document types from ready, non-disabled, non-mounted apps in deployment order. */
	function registeredTypes(
		call?: CommandContext
	): Map<string, DocumentCalleeV1 & { scopeLevels: readonly ('workspace' | 'project')[] }> {
		const types = new Map<
			string,
			DocumentCalleeV1 & { scopeLevels: readonly ('workspace' | 'project')[] }
		>();
		for (const record of records.values()) {
			if (
				record.kind === 'mounted' ||
				record.state !== 'ready' ||
				record.manifest === undefined ||
				isDisabled(record.instance, call)
			) {
				continue;
			}
			for (const declared of record.manifest.ui?.documents ?? []) {
				if (types.has(declared.id)) continue;
				types.set(declared.id, {
					id: declared.id,
					app: record.app,
					instance: record.instance,
					scopeLevels: record.scopeLevels,
					exposeApps: declared.expose?.apps,
				});
			}
		}
		return types;
	}

	/** Live caller check: ready, not globally disabled/gated, and allowed to open in `project` scope. */
	function callerInfo(
		caller: string,
		project: string | undefined,
		call?: CommandContext
	):
		| {
				record: AppRecord;
				granted: ReadonlySet<string>;
				calls: CallsV1;
		  }
		| undefined {
		const record = records.get(caller);
		if (
			record?.manifest === undefined ||
			record.state !== 'ready' ||
			isDisabled(caller, call) ||
			!host.scope.opensIn(caller, record.scopeLevels, project)
		) {
			return undefined;
		}
		passes(call, 'app', caller, true);
		const granted = new Set(
			record.detail.grants.filter((grant) => grant.served).map((grant) => grant.name)
		);
		return { record, granted, calls: record.manifest.calls };
	}

	function canCallType(
		caller: string,
		action: DocumentActionV1,
		typeId: string,
		project: string | undefined,
		call?: CommandContext
	): boolean {
		const info = callerInfo(caller, project, call);
		if (!info) return false;
		const type = registeredTypes(call).get(typeId);
		if (!type) return false;
		passes(call, 'app', type.instance, true);
		if (!host.scope.opensIn(type.instance, type.scopeLevels, project)) return false;
		return documentCallGranted(type, action, caller, info.granted, info.calls);
	}

	function hasAnyGrant(
		caller: string,
		action: DocumentActionV1,
		project: string | undefined,
		call?: CommandContext
	): boolean {
		const info = callerInfo(caller, project, call);
		if (!info) return false;
		for (const type of registeredTypes(call).values()) {
			if (
				host.scope.opensIn(type.instance, type.scopeLevels, project) &&
				documentCallGranted(type, action, caller, info.granted, info.calls)
			) {
				passes(call, 'app', type.instance, true);
				return true;
			}
		}
		return false;
	}

	const namesCurrentProject = (named: string, here: ScopeV1): boolean =>
		here.project !== undefined &&
		(named === here.project || named === host.scope.projects.get(here.project)?.slug);

	/**
	 * Narrow-only check against the shared store's project record, marking replay when narrowed (#6170). The call's entry
	 * keeps that both let it through (#5933).
	 */
	async function projectAllowed(
		actor: AccessActorV1,
		at: ScopeV1,
		context: CommandContext
	): Promise<boolean> {
		if (!passes(context, 'access', at.project, host.scope.allows(actor, at))) return false;
		if (at.project === undefined || !host.scope.projectGate) return true;
		const stored = await host.scope.projectGate.get(host.store, at.project);
		const open = host.scope.allows(actor, at, stored ?? null);
		const ok = passes(context, 'access', at.project, open);
		if (!ok) (context as CommandContext & KernelFieldContext).replay = 'recorded';
		return ok;
	}

	/**
	 * Verifies live caller/callee authorization and scope confinement for an `interface: 'apps'`
	 * shell document mutation. Runs both before `copilot.gate` / `confirmations.gate` (preventing
	 * confirmations for ungranted or missing targets) and again inside `wrapCommands` immediately
	 * before the mutation handler runs (closing TOCTOU windows across confirmation settlement).
	 */
	async function verifyAccess(
		action: DocumentActionV1,
		input: unknown,
		context: CommandContext
	): Promise<CommandResult<never> | undefined> {
		const call = context as CommandContext & KernelFieldContext;
		const caller = call.caller;
		const here = call.scope as ScopeV1;
		if (typeof caller !== 'string') return failure(callNotGranted());

		if (action === 'create') {
			const args = input as { type?: unknown; project?: string | null };
			if (
				typeof args?.type !== 'string' ||
				!canCallType(caller, 'create', args.type, here.project, context)
			) {
				return failure(callNotGranted());
			}
			const named = args.project;
			if (
				named !== undefined &&
				(named === null ? here.project !== undefined : !namesCurrentProject(named, here))
			) {
				return kernelFailure(
					'SCOPE_NOT_GRANTED',
					'An app creates documents only in the scope it runs in',
					"Call document-create with no project: scope is the shell's"
				);
			}
			if (!(await projectAllowed(context.actor, here, context))) {
				return kernelFailure(
					'PROJECT_NOT_FOUND',
					'No project with that name is available to you',
					'List the projects you can open with project-list'
				);
			}
			return undefined;
		}

		if (!hasAnyGrant(caller, action, here.project, context)) {
			return failure(callNotGranted());
		}

		const args = input as { document?: unknown; project?: string | null };
		const docId = typeof args?.document === 'string' && args.document !== '' ? args.document : '';
		if (docId !== '' && typeof call.traceId === 'string')
			host.docOrder?.(call.traceId, `doc:${docId}`).read();
		const record =
			docId !== '' ? await host.store.get<DocumentRecordV1>('document', docId) : undefined;
		// Identical DOCUMENT_NOT_FOUND for missing, out-of-scope, forbidden, and ungranted-type records
		// so a caller granted `action` on type A cannot probe whether a document ID exists for type B.
		if (
			!record ||
			record.workspace !== here.workspace ||
			record.scope.workspace !== here.workspace ||
			record.scope.project !== here.project ||
			!(await projectAllowed(context.actor, record.scope, context)) ||
			!canCallType(caller, action, record.type, here.project, context)
		) {
			return documentNotFound();
		}
		if (action === 'move') {
			const named = args.project;
			if (named === null) {
				if (records.get(caller)?.scopeLevels.includes('workspace') !== true) {
					return kernelFailure(
						'SCOPE_NOT_GRANTED',
						'This app cannot move documents to workspace level',
						'Declare workspace in app.scope_levels, or keep the document in its project'
					);
				}
			} else if (typeof named === 'string' && !namesCurrentProject(named, here)) {
				return kernelFailure(
					'SCOPE_NOT_GRANTED',
					'An app cannot move a document to another project',
					"Move only within the app's scope, or, of a type made there, to workspace level with project: null"
				);
			}
		}
		return undefined;
	}

	/** `result`, which a replay takes from its entry when what let the call in is what refused it since (#5933). */
	const kept = <T extends CommandResult>(result: T, context: CommandContext): T => {
		if (!result.success && takenBack(context))
			(context as CommandContext & KernelFieldContext).replay = 'recorded';
		return result;
	};

	const gate: CommandMiddleware = async (name, input, context, next) => {
		const action = actionOf(name);
		if (context.interface !== 'apps' || action === undefined) return next();
		const refused = await verifyAccess(action, input, context);
		if (refused) return kept(refused, context);
		return next();
	};

	const wrapCommands = (given: readonly AnyZodCommandDefinition[]): AnyZodCommandDefinition[] =>
		given.map((command) => {
			const action = actionOf(command.name);
			if (action === undefined) return command;
			return {
				...command,
				expose: { ...command.expose, apps: true },
				async handler(input, context) {
					// Re-verify live authorization immediately before mutating (closes TOCTOU across slot/inbox confirmations).
					const refused = await verifyAccess(action, input, context);
					if (refused) return kept(refused, context);
					if (command.name !== 'document-create')
						return kept(await command.handler(input, context), context);
					const args = input as { recent?: unknown } | null | undefined;
					const clean =
						args && typeof args === 'object' && args.recent === true
							? { ...args, recent: false }
							: input;
					return kept(await command.handler(clean, context), context);
				},
			};
		});

	const admitsCall = (
		caller: string,
		command: string,
		scope: ScopeV1 | undefined,
		input: unknown
	): boolean => {
		const action = actionOf(command);
		if (action === undefined) return false;
		const project = typeof scope?.project === 'string' ? scope.project : undefined;
		if (action === 'create') {
			const typeId = (input as { type?: unknown } | null | undefined)?.type;
			return typeof typeId === 'string' && canCallType(caller, 'create', typeId, project);
		}
		return hasAnyGrant(caller, action, project);
	};

	const allowed = (
		caller: string,
		command: string,
		scope: ScopeV1,
		input?: unknown,
		call?: CommandContext
	): boolean => {
		const action = actionOf(command);
		if (action === undefined) return false;
		if (action === 'create') {
			const typeId = (input as { type?: unknown } | null | undefined)?.type;
			if (typeof typeId === 'string')
				return canCallType(caller, 'create', typeId, scope.project, call);
		}
		return hasAnyGrant(caller, action, scope.project, call);
	};

	const inactivePrompt = async (
		command: string,
		context: CommandContext,
		isActive: (instance: string) => Promise<boolean>
	) => {
		const caller = (context as KernelFieldContext).caller;
		if (
			context.interface !== 'apps' ||
			typeof caller !== 'string' ||
			actionOf(command) === undefined ||
			(await isActive(caller))
		) {
			return undefined;
		}
		return {
			title: command,
			prompt: `Allow ${caller} to run ${command} while it is not active.`,
			danger: false,
			instance: 'shell',
		};
	};

	return {
		actionOf,
		isDocumentActionCommand: (command) => actionOf(command) !== undefined,
		hasAnyGrant,
		isDisabled,
		admitsCall,
		allowed,
		inactivePrompt,
		gate,
		wrapCommands,
	};
}
