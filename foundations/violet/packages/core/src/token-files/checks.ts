/**
 * The value checks an import shares with the token changes (#1325): a value is held to the type
 * the token will have once written.
 */
import { type CssValueMetadata, checkCssTokenValue } from '../css/token-value.js';
import type { FlatToken } from './flatten.js';

/** What an import already knows of a token id on the node it writes to */
export interface KnownToken {
	/** The metadata the node resolves the token with */
	metadata?: CssValueMetadata;
	/** The import writes an override, so the resolver keeps `metadata`, not the file's */
	becomesOverride: boolean;
}

/** The metadata a value is held to: the token's own, unless the write keeps another */
export function importedTokenType(
	token: FlatToken,
	known: KnownToken | undefined,
): CssValueMetadata | undefined {
	if (known?.becomesOverride) return known.metadata ?? token.metadata;
	return token.metadata?.type ? token.metadata : (known?.metadata ?? token.metadata);
}

/** Each token whose value cannot reach CSS safely for the type it will have, as `'id' problem` */
export function unsafeImportValues(
	tokens: readonly FlatToken[],
	known: (tokenId: string) => KnownToken | undefined = () => undefined,
): string[] {
	return tokens.flatMap((token) => {
		const problem = checkCssTokenValue(token.value, importedTokenType(token, known(token.id)));
		return problem ? [`'${token.id}' ${problem}`] : [];
	});
}
