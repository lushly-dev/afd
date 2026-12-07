import {
	ConstraintSetInputSchema,
	describeConstraintSet,
	findDuplicateConstraintIds,
	setConstraints,
	validateConstraintSemantics,
} from '@lushly-dev/violet-core/engine';
import { z } from 'zod';
import { type CommandResult, success } from '../../types/command-result.js';
import { mutationStamp } from '../context-sources.js';
import { analysisFailure, collectRefs, coreScope, resolveBoundScope } from '../node-scope.js';
import type { CommandContext } from '../registry.js';
import { VIOLET_EXPOSE, defineVioletCommand } from '../registry.js';

/** The constraint-list checks violet-import-tree and violet-export-tree share; the work is violet-core's */
export { findDuplicateConstraintIds, validateConstraintSemantics };

// =============================================================================
// Input/Output Schemas
// =============================================================================

const InputSchema = ConstraintSetInputSchema;

const OutputSchema = z.object({
	nodeId: z.string(),
	constraintsSet: z.number(),
	totalConstraints: z.number(),
});

type Input = z.input<typeof InputSchema>;
type Output = z.infer<typeof OutputSchema>;

// =============================================================================
// Handler
// =============================================================================

/** Sets the constraints through violet-core's `setConstraints` */
async function handler(rawInput: Input, context: CommandContext): Promise<CommandResult<Output>> {
	const input = InputSchema.parse(rawInput);
	const bound = await resolveBoundScope(context);
	try {
		const result = await setConstraints(coreScope(context, bound), input, mutationStamp(context));
		return success(
			{
				nodeId: result.nodeId,
				constraintsSet: result.constraintsSet,
				totalConstraints: result.totalConstraints,
			},
			{ reasoning: describeConstraintSet(result) },
		);
	} catch (error) {
		return analysisFailure(error, context, bound);
	}
}

// =============================================================================
// Command Definition
// =============================================================================

export const setCommand = defineVioletCommand<typeof InputSchema, Output>({
	name: 'violet-constraint-set',
	description: 'Define constraints for a node',
	category: 'constraint',
	mutation: true,
	expose: VIOLET_EXPOSE,
	nodeScope: { mode: 'subtree', refs: (input) => collectRefs(input.nodeId as string) },
	inputSchema: InputSchema,
	outputSchema: OutputSchema,
	handler,
	examples: [
		{
			description: 'Set color format constraint',
			input: {
				nodeId: 'global-base',
				constraints: [
					{
						id: 'color-hex',
						name: 'Colors must be hex format',
						config: { type: 'pattern', pattern: '^#[0-9A-Fa-f]{6}$' },
						applyTo: 'color.*',
						severity: 'error',
					},
				],
			},
		},
		{
			description: 'Set spacing scale constraint',
			input: {
				nodeId: 'global-base',
				constraints: [
					{
						id: 'spacing-8px',
						name: 'Spacing must be 8px multiples',
						config: { type: 'scale', base: 8 },
						applyTo: 'spacing.*',
						severity: 'error',
					},
				],
			},
		},
		{
			description: 'Merge a two-stage ramp constraint without replacing existing constraints',
			input: {
				nodeId: 'global-base',
				merge: true,
				constraints: [
					{
						id: 'space-ramp',
						name: 'Spacing tokens use ref.space.*',
						config: {
							type: 'ramp',
							ramp: 'ref.space.*',
							requireOffRampReason: true,
							repeatThreshold: 2,
						},
						applyTo: 'space.*',
						severity: 'error',
					},
				],
			},
		},
	],
});
