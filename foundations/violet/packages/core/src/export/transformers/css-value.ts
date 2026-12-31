import { UnsafeCssValueError, checkCssToken, cssValueKind } from '../../css/token-value.js';
import type { ResolvedToken } from '../../types/token.js';
import { formatShadow } from './shadow.js';

/** Use the resolved structure, since resolvedValue already contains JSON for composites. */
export function cssExportValue(
	token: ResolvedToken,
	prefix = '',
	scss = false,
): string | number | null {
	const problem = checkCssToken(token, prefix);
	if (problem) throw new UnsafeCssValueError(token.id, problem);
	const value = token.finalValue ?? token.value;
	if (value && typeof value === 'object' && !('web' in value) && !('ref' in value)) {
		if (cssValueKind(token.metadata) === 'shadow') return formatShadow(value);
		if (scss) return null;
		throw new UnsafeCssValueError(
			token.id,
			'unsupported CSS composite, export as a token file instead',
		);
	}
	return token.resolvedValue;
}
