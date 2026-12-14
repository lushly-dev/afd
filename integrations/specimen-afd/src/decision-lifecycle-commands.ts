/** AFD command definitions for `decision-discard` and `decision-restore` (Design Decisions Phase 6). */

import type { CommandResult } from '@lushly-dev/afd-core';
import { defineCommand } from '@lushly-dev/afd-server/define';
import {
	decisionDiscardRequestSchema,
	decisionDiscardResultSchema,
	decisionRestoreRequestSchema,
	decisionRestoreResultSchema,
} from '@lushly-dev/specimen/schema';
import type {
	DecisionDiscardRequest,
	DecisionDiscardResult,
	DecisionRestoreRequest,
	DecisionRestoreResult,
} from '@lushly-dev/specimen/types';
import type { z } from 'zod';

export interface DecisionLifecycleBench {
	discardDecision?(request: DecisionDiscardRequest): Promise<DecisionDiscardResult>;
	restoreDecision?(request: DecisionRestoreRequest): Promise<DecisionRestoreResult>;
}

type ResultRunner = <T>(
	operation: () => T | Promise<T>,
	output: z.ZodType<T>,
	code: string,
	suggestion: string
) => Promise<CommandResult<T>>;

function unsupportedBenchError(commandName: 'decision-discard' | 'decision-restore'): Error {
	const method = commandName === 'decision-discard' ? 'discardDecision' : 'restoreDecision';
	return Object.assign(new Error(`Bench does not implement ${commandName}.`), {
		code: 'SPECIMEN_UNSUPPORTED',
		suggestion: `Use createSpecimenBench from @lushly-dev/specimen or implement ${method} on the bench adapter.`,
	});
}

export function createDecisionLifecycleCommands(
	bench: DecisionLifecycleBench,
	runResult: ResultRunner
) {
	const common = {
		category: 'decision',
		expose: { mcp: true, cli: true },
		version: '0.1.0',
	} as const;

	const decisionDiscard = defineCommand({
		...common,
		name: 'decision-discard',
		description:
			'Move kept variants of a current choice decision to discarded under specimens/decisions/ (never running git commit), recording the current git revision in discardedAt and returning the specimen exports (module, exportName) that can now be deleted. Refuses discarding the chosen variant (CHOSEN_VARIANT; use decision-record with supersedes to change the choice first) or unknown variants (VARIANT_NOT_FOUND). Requires human confirmation over MCP.',
		mutation: true,
		confirmPrompt:
			'Discard these kept variants from the design decision under specimens/decisions/?',
		errors: ['DECISION_NOT_FOUND', 'CHOSEN_VARIANT', 'VARIANT_NOT_FOUND'],
		input: decisionDiscardRequestSchema,
		output: decisionDiscardResultSchema,
		handler: async (input) =>
			runResult(
				() => {
					if (!bench.discardDecision) throw unsupportedBenchError('decision-discard');
					return bench.discardDecision(input);
				},
				decisionDiscardResultSchema,
				'SPECIMEN_DECISION_DISCARD_FAILED',
				'Check the decision id (use decision-list) and kept variant ids, then run decision-discard again.'
			),
	});

	const decisionRestore = defineCommand({
		...common,
		name: 'decision-restore',
		description:
			'Move discarded variants of a current choice decision back to kept under specimens/decisions/ (never running git commit) when their specimen exports still exist in the codebase. Refuses with EXPORT_MISSING naming the missing export and the discardedAt revision to recover it from when an export was deleted. Requires human confirmation over MCP.',
		mutation: true,
		confirmPrompt:
			'Restore these discarded variants back to kept on the design decision under specimens/decisions/?',
		errors: ['DECISION_NOT_FOUND', 'VARIANT_NOT_FOUND', 'CHOSEN_VARIANT', 'EXPORT_MISSING'],
		input: decisionRestoreRequestSchema,
		output: decisionRestoreResultSchema,
		handler: async (input) =>
			runResult(
				() => {
					if (!bench.restoreDecision) throw unsupportedBenchError('decision-restore');
					return bench.restoreDecision(input);
				},
				decisionRestoreResultSchema,
				'SPECIMEN_DECISION_RESTORE_FAILED',
				'Check the decision id (use decision-list) and ensure the variant export exists in the codebase, then run decision-restore again.'
			),
	});

	return { decisionDiscard, decisionRestore } as const;
}
