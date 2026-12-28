/**
 * @fileoverview What the `late-documents` and `late-editor` chunks use at run time, handed to them by `late`
 * (phase 2 specification, 2.4). `documents.ts` and `editor-commands.ts` import types alone: a module first paint or `late` also imports,
 * imported statically by that chunk too, would be parted by the bundler into a chunk of its own, and first
 * paint would load more chunks, each an import line and its gzip overhead (measured at 255 bytes and 653
 * gzip on step 9's first build). So every shared function reaches it here.
 */

import type { CommandContext, CommandResult } from '@lushly-dev/afd-core';
import {
	type AnyZodCommandDefinition,
	defineCommandWithSchema,
	success,
} from '@lushly-dev/afd-server/define';
import {
	array,
	boolean,
	enum as choice,
	int,
	maximum,
	maxLength,
	minimum,
	minLength,
	nullable,
	number,
	optional,
	record,
	safeParse,
	strictObject,
	string,
	union,
	unknown,
	xor,
	type ZodMiniType,
} from 'zod/mini';
import type { ConnectedCommands } from '../documents/connected-sync.js';
import {
	callNow,
	DOCUMENT_INPUT_MAX_BYTES,
	DOCUMENT_TABLE,
	documentContentKey,
	markOversized,
	sameScope,
	stampOf,
} from '../documents/document-types.js';
import { kernelFailure, PAGE_DECIDED } from '../errors.js';
import { personOf } from '../scope/access.js';
import type { DocumentKit } from '../scope/command-kit.js';
import { archivedRefusal, setMain } from '../scope/main-state.js';
import { projectNotFound } from '../scope/middleware.js';
import { again, passes, unarchived } from '../scope/passed-checks.js';
import { CALL_MARK } from '../scope/runtime.js';
import { notLoaded } from '../scope/scope-commands.js';
import { scopeKeyOf, storeRecordId } from '../scope/store-id.js';

/** What a command's schema finds wrong with an input, for a confirmation to say, or undefined where it fits. */
export const inputFault = (
	command: AnyZodCommandDefinition,
	input: unknown
): string | undefined => {
	const parsed = safeParse(command.inputSchema as ZodMiniType, input);
	return parsed.success ? undefined : (parsed.error.issues[0]?.message ?? 'it is invalid');
};

/** What only connected apps' documents need (D263), a chunk of its own. */
export const connectedParts = () => import('./connected-parts.js');

export const DOCUMENT_KIT: DocumentKit<ConnectedCommands> = Object.freeze({
	define: defineCommandWithSchema,
	success,
	kernelFailure,
	pageDecided: Object.freeze({ details: Object.freeze({ [PAGE_DECIDED]: true }) }),
	notLoaded,
	personOf,
	projectNotFound,
	archivedRefusal,
	passes,
	unarchived,
	again,
	setMain,
	/** Whether a call is a person's or an agent's in this page, which has an active scope; a server's is not (3.3). */
	marked: (context: object): boolean =>
		(context as { [CALL_MARK]?: string })[CALL_MARK] !== undefined,
	documentContentKey,
	scopeKeyOf,
	storeRecordId,
	callNow,
	stampOf,
	connected: async <T>(
		context: CommandContext,
		use: (made: ConnectedCommands) => T | Promise<T>
	): Promise<T | CommandResult<never>> => {
		const made = await connectedParts().catch(() => undefined);
		return made ? await use(made) : notLoaded(context, "What a connected app's documents need");
	},
	sameScope,
	table: DOCUMENT_TABLE,
	maxBytes: DOCUMENT_INPUT_MAX_BYTES,
	markOversized,
	/**
	 * What a document's content counts against `storeBytes`, as the `store` grant counts a record (section 11): the
	 * UTF-8 bytes of `{ key, value }` as JSON. Measured here, not with `limits.ts`' `jsonBytes`, so `late` imports no value
	 * of first paint's limits module, which would part it into a shared chunk of its own (phase 3 specification, 13).
	 */
	contentBytes: (key: string, value: unknown): number =>
		new TextEncoder().encode(JSON.stringify({ key, value })).length,
	z: Object.freeze({
		array,
		boolean,
		enum: choice,
		int,
		maximum,
		maxLength,
		minimum,
		minLength,
		nullable,
		number,
		optional,
		record,
		strictObject,
		string,
		union,
		unknown,
		xor,
	}),
});

export type { DocumentKit };
