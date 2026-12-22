import { sanitizeResolutionError, scopeResolvedToken } from '@lushly-dev/violet-core/analysis';
import {
	UnsafeCssSelectorError,
	UnsafeCssValueError,
	checkCssToken,
} from '@lushly-dev/violet-core/css';
import {
	InheritanceResolutionError,
	matchesGlob,
	resolveInheritance,
	transformerRegistry,
} from '@lushly-dev/violet-core/engine';
import type { ResolvedToken } from '@lushly-dev/violet-core/types';
import { z } from 'zod';
import { ErrorCodes, failure, success } from '../../types/command-result.js';
import { collectRefs, resolveBoundScope } from '../node-scope.js';
import type { CommandContext } from '../registry.js';
import { VIOLET_EXPOSE, defineVioletCommand } from '../registry.js';

/**
 * Input schema for export command
 */
const InputSchema = z.object({
	nodeId: z.string().min(1),
	format: z.enum([
		'json',
		'css',
		'scss',
		'typescript',
		'swift',
		'kotlin',
		'dart',
		'tailwind',
		'lua',
	]),
	output: z.string().optional(), // File path (not used in handler, for CLI)
	filter: z.string().optional(), // Glob pattern
	excludePrefixes: z.array(z.string().min(1)).optional(), // Omit tokens starting with any prefix (e.g. ["ref."])
	prefix: z.string().optional(), // Variable prefix
	selector: z.string().optional(), // CSS selector (default: :root)
	pretty: z.boolean().default(true),
	includeComments: z.boolean().default(false),
	groupByCategory: z.boolean().default(false),
	exportStyle: z.enum(['flat', 'nested']).default('nested'),
	exportType: z.enum(['named', 'default', 'both']).default('both'),
	// Mobile-specific options
	className: z.string().optional(), // Swift/Kotlin/Dart class name
	accessLevel: z.enum(['public', 'internal', 'private']).optional(), // Swift access level
	packageName: z.string().optional(), // Kotlin package name
	// Tailwind-specific options
	esm: z.boolean().optional(), // Use ES modules for Tailwind config
	// Lua-specific options
	themeMap: z.record(z.string(), z.string()).optional(), // FenUI semantic name -> color token ID
	// CSS-specific options
	outputReferences: z.boolean().default(false), // Emit aliases as var(--target) instead of values
});

/**
 * Output schema for export command
 */
const OutputSchema = z.object({
	format: z.string(),
	content: z.string(),
	tokenCount: z.number(),
	nodeId: z.string(),
	outputPath: z.string().optional(),
});

type Output = z.infer<typeof OutputSchema>;

/**
 * Export command
 *
 * Export resolved tokens to various formats.
 */
export const exportCommand = defineVioletCommand<typeof InputSchema, Output>({
	name: 'violet-node-export',
	description:
		'Export tokens to various formats (json, css, scss, typescript, swift, kotlin, dart, tailwind, lua)',
	category: 'export',
	mutation: false,
	expose: VIOLET_EXPOSE,
	nodeScope: { mode: 'subtree', refs: (input) => collectRefs(input.nodeId as string) },
	inputSchema: InputSchema,
	outputSchema: OutputSchema,

	async handler(rawInput, context: CommandContext) {
		const input = InputSchema.parse(rawInput);
		const { db } = context;

		// Verify node exists
		const node = await db.getNode(input.nodeId);
		if (!node) {
			return failure({
				code: ErrorCodes.NODE_NOT_FOUND,
				message: `Node '${input.nodeId}' not found`,
				suggestion: `Use 'violet-node-list' to see available nodes`,
			});
		}

		// Get transformer
		const transformer = transformerRegistry.get(input.format);
		if (!transformer) {
			return failure({
				code: ErrorCodes.VALIDATION_ERROR,
				message: `Unknown export format '${input.format}'`,
				suggestion:
					'Available formats: json, css, scss, typescript, swift, kotlin, dart, tailwind, lua',
			});
		}

		// Resolve tokens for node
		// Uses the same resolver as violet-token-resolve so exports always match it
		// (overrides, resets, copies, includes and includePolicy).
		const ancestryChain = await db.getAncestryChain(input.nodeId);
		const bound = await resolveBoundScope(context);
		let tokens: ResolvedToken[];
		try {
			// A bound caller's tokens withhold what another branch wrote (#3929, #4408)
			tokens = (await resolveInheritance(db, input.nodeId, ancestryChain, false))
				.map((token) => scopeResolvedToken(token, bound))
				.sort((a, b) => a.id.localeCompare(b.id));
		} catch (error) {
			if (error instanceof InheritanceResolutionError) {
				return failure({
					code: ErrorCodes.CIRCULAR_REFERENCE,
					message: sanitizeResolutionError(error, bound),
					suggestion:
						'Remove the copy or include that creates the loop (see violet-token-lineage / violet-node-get) and export again',
				});
			}
			throw error;
		}

		if (input.outputReferences && input.format !== 'css') {
			return failure({
				code: ErrorCodes.VALIDATION_ERROR,
				message: `outputReferences is only supported for css exports, not ${input.format}`,
				suggestion: 'Drop outputReferences to export resolved values',
			});
		}

		// Apply filter and excludePrefixes. References were already followed against the
		// whole node, so a kept token can still point at an excluded one (cssTransformer
		// emits the resolved literal when an alias target is excluded).
		let filteredTokens = tokens;
		if (input.filter) {
			const filter = input.filter;
			filteredTokens = filteredTokens.filter((t) => matchesGlob(t.id, filter));
		}
		if (input.excludePrefixes && input.excludePrefixes.length > 0) {
			const excluded = input.excludePrefixes;
			filteredTokens = filteredTokens.filter((t) => !excluded.some((p) => t.id.startsWith(p)));
		}

		// Exports never emit unresolved aliases: fail on the first broken reference.
		const broken = filteredTokens.find((t) => t.referenceError);
		if (broken?.referenceError) {
			const { code, message } = broken.referenceError;
			return failure({
				code: ErrorCodes[code],
				message,
				suggestion:
					code === 'NOT_IMPLEMENTED'
						? `Replace the transform on '${broken.id}' with a literal value`
						: code === 'CIRCULAR_REFERENCE'
							? `Point one of the tokens in the loop at a literal value (see violet-token-resolve for '${input.nodeId}')`
							: `Add the referenced token to '${input.nodeId}' or one of its ancestors, or fix the reference on '${broken.id}'`,
			});
		}

		// CSS and SCSS write values as they are, so a value that could leave its
		// declaration is refused, for stores written before writes were checked (#1325)
		if (input.format === 'css' || input.format === 'scss') {
			const prefix =
				input.format === 'css' && input.prefix ? `${input.prefix}-` : (input.prefix ?? '');
			const unsafe = filteredTokens.flatMap((t) => {
				const problem = checkCssToken(t, prefix);
				return problem ? [`'${t.id}': ${problem}`] : [];
			});
			if (unsafe.length > 0) {
				return failure({
					code: ErrorCodes.INVALID_TOKEN_VALUE,
					message: `${unsafe.length} token(s) cannot be written to ${input.format} safely: ${unsafe.slice(0, 10).join('; ')}${unsafe.length > 10 ? '; …' : ''}`,
					suggestion: `Fix each value with 'violet-token-override' at the node that sets it (see violet-token-lineage), rename a token whose id is refused, or leave the tokens out with filter`,
				});
			}
		}

		// Transform. Transformers throw when options don't fit the tokens
		// (e.g. a Lua themeMap entry that names a missing color).
		let content: string;
		try {
			content = transformer.transform(filteredTokens, {
				prefix: input.prefix,
				selector: input.selector,
				pretty: input.pretty,
				includeComments: input.includeComments,
				groupByCategory: input.groupByCategory,
				exportStyle: input.exportStyle,
				exportType: input.exportType,
				// Mobile-specific options
				className: input.className,
				accessLevel: input.accessLevel,
				packageName: input.packageName,
				// Tailwind-specific options
				esm: input.esm,
				// Lua-specific options
				themeMap: input.themeMap,
				// CSS-specific options
				outputReferences: input.outputReferences,
			});
		} catch (error) {
			if (error instanceof UnsafeCssValueError) {
				return failure({
					code: ErrorCodes.INVALID_TOKEN_VALUE,
					message: error.message,
					suggestion: `Fix the value of '${error.tokenId}' with 'violet-token-override' at the node that sets it`,
				});
			}
			// Only the css transformer writes the selector, so only it refuses one (#5556)
			if (error instanceof UnsafeCssSelectorError) {
				return failure({
					code: ErrorCodes.VALIDATION_ERROR,
					message: error.message,
					suggestion: error.suggestion,
					details: { field: 'selector' },
				});
			}
			return failure({
				code: ErrorCodes.VALIDATION_ERROR,
				message: `Export to ${input.format} failed: ${error instanceof Error ? error.message : String(error)}`,
				suggestion: 'Check the export options against the tokens in this node',
			});
		}

		return success(
			{
				format: input.format,
				content,
				tokenCount: filteredTokens.length,
				nodeId: input.nodeId,
				outputPath: input.output,
			},
			{
				reasoning: `Exported ${filteredTokens.length} tokens from '${input.nodeId}' to ${input.format} format`,
			},
		);
	},

	examples: [
		{
			description: 'Export to CSS',
			input: { nodeId: 'global-base', format: 'css' },
		},
		{
			description: 'Export to CSS, keeping aliases as var() references',
			input: { nodeId: 'global-base', format: 'css', outputReferences: true },
		},
		{
			description: 'Export to JSON with filter',
			input: { nodeId: 'global-base', format: 'json', filter: 'color.*' },
		},
		{
			description: 'Export to TypeScript with prefix',
			input: {
				nodeId: 'global-base',
				format: 'typescript',
				prefix: 'vlt',
				exportStyle: 'flat',
			},
		},
	],
});
