import type { ApiKeyData } from './types.js';

// Scopes and hashing are shared with the `violet-key-seed` and `violet-key-check`
// commands, so keys generated or checked offline match what the API enforces.
export {
	API_KEY_SCOPES as API_SCOPES,
	DEV_API_KEY_TOKEN as DEV_API_KEY,
	hashApiKeyToken as hashApiKey,
} from '@lushly-dev/violet-core/keys/seeds';

export function isTruthyEnvValue(value: string | undefined): boolean {
	if (!value) {
		return false;
	}

	return ['1', 'true', 'yes', 'on'].includes(value.toLowerCase());
}

export function normalizeApiKeyData(data: ApiKeyData): ApiKeyData {
	return {
		...data,
		scopes: [...new Set(data.scopes)],
	};
}
