/**
 * A resolver call made for a bound caller, shared by the tree export and import. Internal: not
 * exported from the package's entry points. Worker-safe: no Node built-ins.
 */

import { type ResolvedBoundScope, sanitizeResolutionError } from '../analysis/scope.js';
import { InheritanceResolutionError } from '../engine/resolver.js';
import { TokenDomainError } from '../tokens.js';
import { ErrorCodes } from '../types/error-codes.js';

/**
 * A resolver's answer, with a bound caller's inheritance failure (a cycle or depth limit) told as
 * the registry tells it: `CIRCULAR_REFERENCE`, with no node of another branch named. An unbound
 * caller's failure passes through.
 */
export async function resolveForScope<T>(
	bound: ResolvedBoundScope | null | undefined,
	resolve: () => Promise<T>,
): Promise<T> {
	try {
		return await resolve();
	} catch (error) {
		if (bound && error instanceof InheritanceResolutionError) {
			throw new TokenDomainError(
				ErrorCodes.CIRCULAR_REFERENCE,
				sanitizeResolutionError(error, bound),
				'Remove the copy or include that creates the loop, then try again',
				{ retryable: false },
			);
		}
		throw error;
	}
}
