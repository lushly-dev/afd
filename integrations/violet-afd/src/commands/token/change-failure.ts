/**
 * The failure a token change command answers with when violet-core refuses the change. Shared by
 * the four token change commands and violet-change-impact, which stages the same changes.
 */
import type { ResolvedBoundScope } from '@lushly-dev/violet-core/analysis';
import { TokenDomainError } from '@lushly-dev/violet-core/engine';
import { type CommandResult, ErrorCodes } from '../../types/command-result.js';
import { analysisFailure, scopedSuggestion } from '../node-scope.js';
import type { CommandContext } from '../registry.js';

/** What override and subtract suggest for a missing token when the caller cannot list tokens */
const TOKEN_NOT_FOUND_FALLBACK = {
	override: `Use 'violet-token-add' to create a new token, or check the token id and try again`,
	subtract: 'Check the token id and try again',
} as const;

/**
 * The failure for a refused token change. A bound caller's missing node reads as any missing node
 * does, and a token override or subtract cannot find is not pointed at violet-token-resolve when
 * the caller cannot list tokens. Rethrows anything that is not a domain error.
 */
export function tokenChangeFailure(
	error: unknown,
	type: 'add' | 'override' | 'subtract' | 'reset',
	context: CommandContext,
	bound: ResolvedBoundScope | null,
): CommandResult<never> {
	if (
		(type === 'override' || type === 'subtract') &&
		error instanceof TokenDomainError &&
		error.code === ErrorCodes.TOKEN_NOT_FOUND
	) {
		const scoped = new TokenDomainError(
			error.code,
			error.message,
			scopedSuggestion(
				context.scope,
				'tokens:read',
				error.suggestion ?? '',
				TOKEN_NOT_FOUND_FALLBACK[type],
			),
		);
		return analysisFailure(scoped, context, bound);
	}
	return analysisFailure(error, context, bound);
}
