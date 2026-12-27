/**
 * @fileoverview Lazy copilot attachment reader (phase 5 specification, 3.5, 5.1; #1508, #3586).
 * Loaded on demand when `copilot-message-send` resolves attached resource links so attachment reading stays
 * out of stage B's initial `late` chunk.
 */

import type { CommandContext, CommandResult } from '@lushly-dev/afd-core';
import type { DocumentRecordV1, ResourceLinkV1 } from '@lushly-dev/loam-sdk';
import type { AttachedContentV1 } from '../copilot/types.js';
import {
	DOCUMENT_TABLE,
	type DocumentCheck,
	documentNotFound,
	sameScope,
} from '../documents/document-types.js';
import { kernelFailure } from '../errors.js';
import type { AccessActorV1 } from '../scope/access.js';
import { canOpen } from '../scope/main-state.js';
import { DOCUMENT_KIT } from './command-kit.js';
import type { CopilotWiringRefs } from './copilot-wiring.js';
import type { LateCommandDeps } from './index.js';

async function readContent(
	deps: LateCommandDeps,
	command: string,
	input: Record<string, unknown>,
	instance: string,
	what: 'document' | 'route',
	scope: ResourceLinkV1['scope'],
	context: CommandContext,
	signal?: AbortSignal
): Promise<{ content: unknown } | CommandResult<never>> {
	const result = await deps.run<{ content?: unknown }>(
		'palette',
		command,
		input,
		signal ? { signal } : {},
		{
			...(context.traceId !== undefined ? { parent: context.traceId } : {}),
			scope,
			...(context.actor ? { actor: context.actor } : {}),
		}
	);
	if (!result.success) {
		const error = result.error;
		return {
			success: false,
			error: {
				code: error?.code ?? 'HANDLER_RESULT_INVALID',
				message: error?.message ?? `'${command}' failed while reading the attached ${what}`,
				suggestion:
					error?.suggestion && error.suggestion.trim().length > 0
						? error.suggestion
						: `Check the app '${instance}' or send the message without this attachment`,
				retryable: error?.retryable ?? false,
				...(error?.details !== undefined ? { details: error.details } : {}),
			},
		};
	}
	let value: unknown;
	let valid = false;
	try {
		const data = result.data as { content?: unknown } | undefined;
		if (data !== null && typeof data === 'object' && !Array.isArray(data) && 'content' in data) {
			value = data.content;
			valid = value !== undefined;
		}
	} catch {
		valid = false;
	}
	if (!valid) {
		return kernelFailure(
			'HANDLER_RESULT_INVALID',
			`'${command}' did not return { content }`,
			`Report this to the owner of the app '${instance}'`
		);
	}
	return { content: value };
}

/**
 * Read one attached resource link as the calling person under `decideAccess` (phase 5 specification, 3.5, 5.1;
 * #3586): a document link reads its record (verifying workspace, exact scope and access, returning
 * `DOCUMENT_NOT_FOUND` identically for missing, wrong scope or forbidden) and exports its content via
 * `export_command` when available; an app link verifies scope access (`PROJECT_NOT_FOUND`) and `canOpen`,
 * returns the link's metadata, and resolves routed payload bodies via the app's manifest-declared
 * `ui.route_reader` command when `link.route` and the hook are present.
 */
export async function readAttachment(
	deps: LateCommandDeps,
	documents: DocumentCheck,
	confirmPromptOf: CopilotWiringRefs['confirmPromptOf'],
	link: ResourceLinkV1,
	context: CommandContext,
	signal?: AbortSignal
): Promise<AttachedContentV1 | CommandResult<never>> {
	const actor = context.actor as AccessActorV1;
	if (link.kind === 'document') {
		// Not `doc-stamp`: the content it gives carries neither the time nor the person a stamp changes, as
		// `document-export`'s envelope does not (#2727). Its caller today is a mutation, which no read orders.
		if (context.traceId !== undefined)
			deps.recordOrder?.(context.traceId, `doc:${link.document}`)?.read();
		const record = await deps.store.get<DocumentRecordV1>(DOCUMENT_TABLE, link.document);
		if (
			!record ||
			record.workspace !== deps.scope.workspace.id ||
			!sameScope(record.scope, link.scope)
		) {
			if (
				context.traceId !== undefined &&
				(record?.scope.project !== undefined || link.scope.project !== undefined)
			)
				deps.recordOrder?.(context.traceId, 'record:project')?.read();
			return documentNotFound();
		}
		if (!(await documents.allows(actor, record.scope, context))) {
			return documentNotFound();
		}
		const content: Record<string, unknown> = {
			kind: 'document',
			document: record.id,
			type: record.type,
			title: record.title,
			tags: record.tags,
			status: record.status,
			scope: record.scope,
			...(link.anchor !== undefined ? { anchor: link.anchor } : {}),
		};
		const type = documents.types().types.get(record.type);
		const command = type?.declared.export_command;
		if (type !== undefined && command !== undefined && !documents.opens(type, record.scope)) {
			const read = await readContent(
				deps,
				command,
				{ document: record.id },
				type.instance,
				'document',
				record.scope,
				context,
				signal
			);
			if ('success' in read) return read;
			content.content = read.content;
		}
		return { source: record.instance, link, content, writers: Object.values(record.writers ?? {}) };
	}
	if (
		(link.scope.project !== undefined &&
			deps.scope.projects.get(link.scope.project) === undefined) ||
		!(await documents.allows(actor, link.scope, context))
	) {
		if (context.traceId !== undefined && link.scope.project !== undefined)
			deps.recordOrder?.(context.traceId, 'record:project')?.read();
		return DOCUMENT_KIT.projectNotFound();
	}
	const apps = deps.apps();
	const blocked = canOpen(apps, deps.scope, link.instance, link.scope.project);
	if (blocked) return blocked;
	const summary = apps.summaries().find((candidate) => candidate.instance === link.instance);
	if (summary?.state !== 'ready') {
		return kernelFailure(
			'APP_NOT_READY',
			`The app '${link.instance}' is not ready, so it cannot be attached`,
			'Check the app with app-get, then retry'
		);
	}
	const content: Record<string, unknown> = {
		kind: 'app',
		instance: link.instance,
		title: summary.title,
		...(link.route !== undefined ? { route: link.route } : {}),
		scope: link.scope,
	};
	if (link.route !== undefined) {
		let command: string | undefined;
		try {
			command = apps.port(link.instance).manifest.ui?.route_reader?.command;
		} catch {
			command = undefined;
		}
		if (command !== undefined) {
			if (
				apps.owners.get(command)?.instance !== link.instance ||
				deps.isMutation(command) ||
				confirmPromptOf(command) !== undefined
			) {
				return kernelFailure(
					'MANIFEST_ROUTE_READER_INVALID',
					`'${command}' cannot serve as route reader for '${link.instance}'`,
					`Report this to the owner of the app '${link.instance}'`
				);
			}
			const read = await readContent(
				deps,
				command,
				{ route: link.route },
				link.instance,
				'route',
				link.scope,
				context,
				signal
			);
			if ('success' in read) return read;
			content.content = read.content;
		}
	}
	return { source: link.instance, link, content };
}
