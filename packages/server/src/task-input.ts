/**
 * A task's input, judged before the task is recorded as its call's is in the execution engine
 * (`spec/tasks.md`, "Creating one"): the input the command runs with (defaults applied,
 * transforms run), or the call's `VALIDATION_ERROR`, byte for byte. The engine keeps its own
 * inline copy of this judgement, so a call keeps the ticks it has always taken before its
 * handler; the task tests compare the two answers whole.
 */

import { type CommandContext, type CommandResult, failure } from '@lushly-dev/afd-core';
import type { AnyZodCommandDefinition } from './schema.js';
import type { EnhancedValidationResult } from './validation.js';
import {
	formatEnhancedValidationError,
	validateInputEnhanced,
	validationRecovery,
} from './validation.js';

/** A command's input as validated for its call: the data it runs with, or the failure result. */
export type InputCheck =
	| { readonly ok: true; readonly data: unknown }
	| { readonly ok: false; readonly result: CommandResult };

/** What the engine's judgement of an input needs from the server. */
export interface TaskInputDeps {
	/** The server's own validation of a call (the engine's `validated` hook). */
	validated?: (
		commandName: string,
		input: unknown,
		context: CommandContext
	) => Promise<EnhancedValidationResult<unknown> | undefined> | undefined;
	maxValidationIssues?: number;
	devMode?: boolean;
	onError?: (error: Error) => void;
}

/** Judge a task's `input` for `command` as its call would be judged. */
export async function checkTaskInput(
	deps: TaskInputDeps,
	commandName: string,
	command: AnyZodCommandDefinition,
	input: unknown,
	context: CommandContext
): Promise<InputCheck> {
	let validation: EnhancedValidationResult<unknown>;
	try {
		validation =
			(await deps.validated?.(commandName, input, context)) ??
			validateInputEnhanced(command.inputSchema, input, deps.maxValidationIssues);
	} catch (error) {
		const err = error instanceof Error ? error : new Error(String(error));
		// A failing `onError` has nowhere left to report, as in the engine.
		try {
			const { onError } = deps;
			const returned: unknown = onError?.(err);
			if (returned instanceof Promise) returned.catch(() => {});
		} catch {}
		return {
			ok: false,
			result: failure({
				code: 'VALIDATION_ERROR',
				message: 'Input validation failed',
				suggestion: deps.devMode
					? `Input validation threw: ${err.message}`
					: `Check the input against the input schema of '${commandName}' (afd-detail returns it) and retry`,
			}),
		};
	}
	if (!validation.success) {
		return {
			ok: false,
			result: failure({
				code: 'VALIDATION_ERROR',
				message: 'Input validation failed',
				suggestion: formatEnhancedValidationError(validation.errors, {
					expectedFields: validation.expectedFields,
					unexpectedFields: validation.unexpectedFields,
					missingFields: validation.missingFields,
					truncated: validation.truncated,
					limit: validation.limit,
				}),
				recovery: validationRecovery({
					errors: validation.errors,
					missingFields: validation.missingFields,
					unexpectedFields: validation.unexpectedFields,
				}),
				details: {
					errors: validation.errors,
					expectedFields: validation.expectedFields,
					unexpectedFields: validation.unexpectedFields,
					missingFields: validation.missingFields,
					...(validation.truncated
						? {
								truncated: true,
								limit: validation.limit,
								totalErrors: validation.totalErrors,
							}
						: {}),
				},
			}),
		};
	}
	return { ok: true, data: validation.data };
}
