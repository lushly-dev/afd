/**
 * @fileoverview What `document-export` answers and `document-import` makes (documents specification, 4.1), in a chunk
 * of its own that the first of them loads. `documents.ts` holds both definitions, and hands this what its other
 * commands use too, so this imports types alone (`late/command-kit.ts` says why).
 */

import type { CommandContext, CommandResult } from '@lushly-dev/afd-core';
import type { DocumentRecordV1 } from '@lushly-dev/loam-sdk';
import type { DocumentKit } from '../scope/command-kit.js';
import type { ScopeV1 } from '../scope/records.js';
import type { RegisteredTypeV1 } from './document-types.js';
import type { DocumentCommandDeps } from './documents.js';
import type { KitContentHooks } from './kit-content.js';

/** The export envelope (4.1). */
export interface DocumentEnvelopeV1 {
	loam_document: 1;
	type: string;
	content_version: number;
	title: string;
	tags: string[];
	content: unknown;
}

/** A record made from one, and the type's own command that takes its content, with none for the shell's own types. */
export type ImportedDocumentV1 = DocumentRecordV1 & {
	next: { command: string; input: { document: string; content: unknown }; scope: ScopeV1 };
};

/** What the document commands share: each answers a refusal or what it found. */
export interface EnvelopeShared {
	deps: DocumentCommandDeps;
	kit: DocumentKit;
	target(
		named: string | null | undefined,
		context: CommandContext
	): Promise<ScopeV1 | CommandResult<never>>;
	archived(at: ScopeV1, context: CommandContext): Promise<CommandResult<never> | undefined>;
	typeOf(type: string, context: CommandContext): RegisteredTypeV1 | CommandResult<never>;
	levelRefusal(type: RegisteredTypeV1, at: ScopeV1): CommandResult<never> | undefined;
	titleRefusal(title: string): CommandResult<never> | undefined;
	tagsRefusal(tags: readonly string[]): CommandResult<never> | undefined;
	recordOf(
		type: RegisteredTypeV1,
		at: ScopeV1,
		title: string,
		tags: string[],
		context: CommandContext
	): DocumentRecordV1;
	isRefusal(found: unknown): found is CommandResult<never>;
	invalid(message: string, suggestion: string): CommandResult<never>;
}

export function documentEnvelopes({
	deps,
	kit: { success, kernelFailure, markOversized },
	target,
	archived,
	typeOf,
	levelRefusal,
	titleRefusal,
	tagsRefusal,
	recordOf,
	isRefusal,
	invalid,
}: EnvelopeShared) {
	const { scope, check } = deps;
	return {
		async exported(
			document: string,
			context: CommandContext
		): Promise<CommandResult<DocumentEnvelopeV1>> {
			const record = await check.find(document, 'document-export', context);
			if (isRefusal(record)) return record;
			const type = typeOf(record.type, context);
			if (isRefusal(type)) return type;
			const command = type.declared.export_command;
			// A kit type's content is the shell's row, read whole into the envelope (phase 7 specification, 13.1).
			const kit = type.kit && (await deps.kit?.exported(record, context));
			if (command === undefined && kit === undefined) {
				return kernelFailure(
					'DOCUMENT_EXPORT_UNAVAILABLE',
					`The type '${type.id}' declares no export command, and the shell never reads content`,
					`Ask the owner of '${type.instance}' to declare export_command`
				);
			}
			// A nested query at the document's scope, journaled under this call (11.1).
			const exported =
				kit !== undefined
					? success({ content: kit })
					: await deps.run<{ content?: unknown }>(
							context.interface === 'agent' || context.interface === 'apps'
								? context.interface
								: 'palette',
							command as string,
							{ document: record.id },
							{},
							{
								parent: context.traceId ?? '',
								scope: record.scope,
								...(context.actor ? { actor: context.actor } : {}),
							}
						);
			if (!exported.success) return exported as CommandResult<never>;
			const data = exported.data as { content?: unknown } | undefined;
			if (data === null || typeof data !== 'object' || !('content' in data)) {
				return kernelFailure(
					'HANDLER_RESULT_INVALID',
					`'${command}' did not return { content }`,
					`Report this to the owner of the app '${type.instance}'`
				);
			}
			return success({
				loam_document: 1,
				type: record.type,
				content_version: record.contentVersion,
				title: record.title,
				tags: record.tags,
				content: data.content,
			});
		},

		async imported(
			input: { type: string; envelope?: unknown; title?: string; project?: string | null },
			context: CommandContext
		): Promise<CommandResult<ImportedDocumentV1>> {
			const bound = check.inputBytes();
			if (new TextEncoder().encode(JSON.stringify(input.envelope) ?? '').length > bound) {
				// The kernel's own bound, so its own marks (4.4): journaled without the envelope.
				markOversized(scope, context);
				return kernelFailure(
					'DOCUMENT_CONTENT_TOO_LARGE',
					`The envelope is over ${bound} bytes of JSON`,
					'Import a smaller document; a type whose documents grow past that waits for collaboration'
				);
			}
			const envelope = input.envelope as Partial<DocumentEnvelopeV1> | null;
			if (
				envelope === null ||
				typeof envelope !== 'object' ||
				envelope.loam_document !== 1 ||
				typeof envelope.content_version !== 'number' ||
				!('content' in envelope)
			) {
				return invalid(
					'The envelope is not a document export: it needs loam_document 1, content_version and content',
					'Pass what document-export answered'
				);
			}
			const at = await target(input.project, context);
			if (isRefusal(at)) return at;
			const type = typeOf(input.type, context);
			if (isRefusal(type)) return type;
			// The envelope names its type, and it is this one (4.1).
			if (envelope.type !== type.id) {
				return kernelFailure(
					'DOCUMENT_TYPE_MISMATCH',
					`The envelope holds a '${String(envelope.type).slice(0, 64)}', not a '${type.id}'`,
					'Import it as the type it was exported from'
				);
			}
			if (envelope.content_version > type.contentVersion) {
				return kernelFailure(
					'DOCUMENT_IMPORT_VERSION_NEWER',
					`The envelope's content is version ${envelope.content_version}, newer than this app's ${type.contentVersion}`,
					`Update the app '${type.instance}', then import it again`
				);
			}
			const command = type.declared.import_command;
			if (command === undefined && !type.kit) {
				return kernelFailure(
					'DOCUMENT_IMPORT_UNAVAILABLE',
					`The type '${type.id}' declares no import command`,
					`Ask the owner of '${type.instance}' to declare import_command`
				);
			}
			const refused =
				(await archived(at, context)) ?? levelRefusal(type, at) ?? check.opens(type, at, context);
			if (refused) return refused;
			const title =
				input.title ?? (typeof envelope.title === 'string' ? envelope.title : type.title);
			const tags = Array.isArray(envelope.tags)
				? envelope.tags.filter((tag) => typeof tag === 'string')
				: [];
			const bad = titleRefusal(title) ?? tagsRefusal(tags);
			if (bad) return bad;
			// The record alone: a nested mutation is refused (D68), so the type's import command is the next call.
			const record = recordOf(type, at, title, tags, context);
			const undo = { undoCommand: 'document-trash', undoArgs: { document: record.id } };
			// A kit type's content is the shell's: checked, and written with the record, with no next call (13.1).
			if (command === undefined) {
				const row = (deps.kit as KitContentHooks).imported(record, type, envelope.content, context);
				if (isRefusal(row)) return row;
				await check.put(record, [row], context.traceId);
				return success(record as DocumentRecordV1 & { next: never }, undo);
			}
			await check.put(record, [], context.traceId);
			return success(
				{
					...record,
					// With its scope, since it may be another than this call's.
					next: { command, input: { document: record.id, content: envelope.content }, scope: at },
				},
				undo
			);
		},
	};
}
