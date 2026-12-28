/**
 * @fileoverview Pure type contract for the runtime command kit passed to stage-B domain factories
 * (`late/command-kit.ts` constructs the frozen runtime object). Kept in `scope/` with zero runtime
 * code so every domain (`documents`, `identity`, `settings`, `copilot`, `server`) can type its
 * `kit` parameter without importing from `late/`.
 */

import type { CommandContext, CommandResult } from '@lushly-dev/afd-core';
import type { defineCommandWithSchema, success } from '@lushly-dev/afd-server/define';
import type { DocumentRecordV1 } from '@lushly-dev/loam-sdk';
import type {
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
	strictObject,
	string,
	union,
	unknown,
	xor,
} from 'zod/mini';
import type { KernelFailureExtra, kernelFailure } from '../errors.js';
import type { ScopeV1 } from '../types.js';
import type { personOf } from './access.js';
import type { archivedRefusal, setMain } from './main-state.js';
import type { projectNotFound } from './middleware.js';
import type { again, passes, unarchived } from './passed-checks.js';
import type { ScopeRuntime } from './runtime.js';
import type { notLoaded } from './scope-commands.js';
import type { scopeKeyOf, storeRecordId } from './store-id.js';

/** `Connected` is what `connected` hands over, which the domain it comes from names (`documents/connected-sync.ts`). */
export interface DocumentKit<Connected = unknown> {
	readonly define: typeof defineCommandWithSchema;
	readonly success: typeof success;
	readonly kernelFailure: typeof kernelFailure;
	readonly pageDecided: KernelFailureExtra;
	/** A command whose own chunk did not load. */
	readonly notLoaded: typeof notLoaded;
	readonly personOf: typeof personOf;
	readonly projectNotFound: typeof projectNotFound;
	readonly archivedRefusal: typeof archivedRefusal;
	/** What a check of the call found, for its entry, or the entry's word for it in a replay (#5933). */
	readonly passes: typeof passes;
	readonly unarchived: typeof unarchived;
	readonly again: typeof again;
	readonly setMain: typeof setMain;
	readonly marked: (context: object) => boolean;
	readonly documentContentKey: (id: string) => string;
	readonly scopeKeyOf: typeof scopeKeyOf;
	readonly storeRecordId: typeof storeRecordId;
	readonly callNow: (context: CommandContext, clock?: { now(): number }) => number;
	/** A document write's `updatedAt`, `updatedBy` and per-field app writers (phase 5's 5.3, D200). */
	readonly stampOf: (
		record: Pick<DocumentRecordV1, 'writers'>,
		changes: Partial<DocumentRecordV1>,
		context: CommandContext
	) => Pick<DocumentRecordV1, 'updatedAt' | 'updatedBy' | 'writers'>;
	/**
	 * What `use` answers with the code that only a connected app's documents need (D263), a chunk of its own that the first
	 * use loads, or the refusal where it did not load.
	 */
	readonly connected: <T>(
		context: CommandContext,
		use: (made: Connected) => T | Promise<T>
	) => Promise<T | CommandResult<never>>;
	readonly sameScope: (a: ScopeV1, b: ScopeV1) => boolean;
	readonly table: string;
	readonly maxBytes: number;
	readonly markOversized: (scope: ScopeRuntime, call: CommandContext) => void;
	readonly contentBytes: (key: string, value: unknown) => number;
	readonly z: Readonly<{
		array: typeof array;
		boolean: typeof boolean;
		enum: typeof choice;
		int: typeof int;
		maximum: typeof maximum;
		maxLength: typeof maxLength;
		minimum: typeof minimum;
		minLength: typeof minLength;
		nullable: typeof nullable;
		number: typeof number;
		optional: typeof optional;
		record: typeof record;
		strictObject: typeof strictObject;
		string: typeof string;
		union: typeof union;
		unknown: typeof unknown;
		xor: typeof xor;
	}>;
}
