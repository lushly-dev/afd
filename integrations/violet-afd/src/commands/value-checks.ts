/**
 * The value checks the writing commands share (#1325), whose work is violet-core's: what to do
 * about a value or token id refused as unsafe (#1957), and how an import holds each value to the
 * type its token will have. Internal: not exported from the package's entry points.
 */
export {
	type KnownToken,
	TOKEN_ID_SUGGESTION as tokenIdSuggestion,
	UNSAFE_VALUE_SUGGESTION as unsafeValueSuggestion,
	importedTokenType,
	unsafeImportValues,
} from '@lushly-dev/violet-core/engine';
