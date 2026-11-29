/** @fileoverview The one TOML parse every Loam reader shares: the deployment file's, the app manifest's. */

import { parse as parseToml } from 'smol-toml';

/** Parses TOML the way every reader here wants it: JSON values only, so a date is a string. */
export function parseManifestToml(text: string): Record<string, unknown> {
	return JSON.parse(JSON.stringify(parseToml(text)));
}
