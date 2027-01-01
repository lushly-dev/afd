import {
	NodeCreateInputSchema,
	createNode,
	describeNodeCreation,
} from '@lushly-dev/violet-core/engine';
import {
	IncludePolicySchema,
	NodeStatusSchema,
	NodeTypeSchema,
} from '@lushly-dev/violet-core/types';
import { z } from 'zod';
import { success } from '../../types/command-result.js';
import { mutationStamp } from '../context-sources.js';
import { analysisFailure, collectRefs, coreScope, resolveBoundScope } from '../node-scope.js';
import { withTreeWriteLock } from '../proposals/protection.js';
import type { CommandContext } from '../registry.js';
import { VIOLET_EXPOSE, defineVioletCommand } from '../registry.js';

/**
 * Input schema for violet-node-create command: violet-core's, whose `parentId` has no default so
 * an omitted parent (the bound node for bound keys, or a root) is told apart from an explicit
 * `null` (a root node, which bound keys cannot create).
 */
const InputSchema = NodeCreateInputSchema;

/**
 * Output schema for violet-node-create command
 */
const OutputSchema = z.object({
	node: z.object({
		id: z.string(),
		name: z.string(),
		description: z.string().optional(),
		parentId: z.string().nullable(),
		type: NodeTypeSchema,
		status: NodeStatusSchema,
		sunsetAt: z.string().nullable().optional(),
		replacedBy: z.string().nullable().optional(),
		includes: z.array(z.string()),
		includePolicy: IncludePolicySchema,
		tags: z.array(z.string()),
		createdAt: z.string(),
		updatedAt: z.string(),
	}),
});

type Output = z.infer<typeof OutputSchema>;

/**
 * violet-node-create command
 *
 * Creates a new node in the design system tree. The work is violet-core's `createNode`.
 */
export const nodeCreateCommand = defineVioletCommand<typeof InputSchema, Output>({
	name: 'violet-node-create',
	description: 'Create a new node in the design system tree',
	category: 'node',
	mutation: true,
	expose: VIOLET_EXPOSE,
	nodeScope: {
		mode: 'custom',
		refs: (input) =>
			collectRefs(
				typeof input.parentId === 'string' ? input.parentId : undefined,
				input.includes as string[] | undefined,
				typeof input.replacedBy === 'string' ? input.replacedBy : undefined,
			),
	},
	inputSchema: InputSchema,
	outputSchema: OutputSchema,

	async handler(rawInput, context: CommandContext) {
		// Parse first, so the bound scope is resolved only for valid input
		const input = InputSchema.parse(rawInput);
		return withTreeWriteLock(context, async () => {
			const bound = await resolveBoundScope(context);
			try {
				const { node, warnings } = await createNode(
					coreScope(context, bound),
					input,
					mutationStamp(context),
				);
				return success(
					{ node },
					{
						reasoning: describeNodeCreation(node),
						sources: [{ type: 'node', id: node.id, title: node.name }],
						...(warnings.length > 0 ? { warnings } : {}),
					},
				);
			} catch (error) {
				return analysisFailure(error, context, bound);
			}
		});
	},

	examples: [
		{
			description: 'Create a root node',
			input: {
				name: 'global-base',
				type: 'root',
			},
		},
		{
			description: 'Create a product node',
			input: {
				name: 'xbox',
				parentId: 'global-base',
				type: 'product',
				owner: 'xbox-design@company.com',
			},
		},
		{
			description: 'Create a node with includes',
			input: {
				name: 'my-app',
				parentId: 'global-base',
				type: 'product',
				includes: ['accessibility-enhanced', 'motion-reduced'],
			},
		},
		{
			description: 'Create a deprecated node with a sunset date and its replacement',
			input: {
				name: 'legacy-theme',
				parentId: 'global-base',
				type: 'theme',
				status: 'deprecated',
				sunsetAt: '2027-03-31',
				replacedBy: 'modern-theme',
			},
		},
	],
});
