/**
 * @fileoverview Pure browser-safe `skill://` relative resource URI normalization shared by
 * `@lushly-dev/loam-deployment` and `@lushly-dev/loam-cli/check`. No Node.js builtins.
 */

const HEX_PAIR = /^[0-9A-Fa-f]{2}/;
const UNRESERVED_CHAR = /^[A-Za-z0-9\-._~]$/;
const utf8Encoder = new TextEncoder();

function encodeUriPart(value: string): string {
	let out = '';
	for (const byte of utf8Encoder.encode(value)) {
		if (
			byte <= 0x20 ||
			byte >= 0x7f ||
			byte === 0x22 ||
			byte === 0x3c ||
			byte === 0x3e ||
			byte === 0x5c ||
			byte === 0x5e ||
			byte === 0x60 ||
			byte === 0x7b ||
			byte === 0x7c ||
			byte === 0x7d
		) {
			out += `%${byte.toString(16).toUpperCase().padStart(2, '0')}`;
		} else {
			out += String.fromCharCode(byte);
		}
	}
	return out;
}

function normalizePercent(value: string): string {
	const encoded = encodeUriPart(value);
	const first = encoded.indexOf('%');
	if (first < 0) return encoded;
	let out = encoded.slice(0, first);
	for (const part of encoded.slice(first + 1).split('%')) {
		if (part.length >= 2 && HEX_PAIR.test(part)) {
			const hex = part.slice(0, 2);
			const ch = String.fromCharCode(Number.parseInt(hex, 16));
			out += UNRESERVED_CHAR.test(ch) ? ch : `%${hex.toUpperCase()}`;
			out += part.slice(2);
		} else {
			out += `%${part}`;
		}
	}
	return out;
}

/**
 * Normalizes a skill file's relative path against `skill://<skillPath>/`, matching AFD's
 * `SkillCatalog` resource URI rules (`spec/mcp-resources.md`). Returns `undefined` if invalid.
 */
export function skillResourceKey(skillPath: string, relFile: string): string | undefined {
	if (relFile === '' || relFile.includes('\\') || !relFile.isWellFormed()) return undefined;
	const parts = relFile.split('/');
	if (parts.some((seg) => seg === '' || seg === '.' || seg === '..')) return undefined;
	const root = normalizePercent(`skill://${skillPath}/`);
	const normalized = normalizePercent(`skill://${skillPath}/${relFile}`);
	if (!normalized.startsWith(root)) return undefined;
	const relative = normalized.slice(root.length);
	const cut = relative.search(/[?#]/);
	const path = cut < 0 ? relative : relative.slice(0, cut);
	const suffix = cut < 0 ? '' : relative.slice(cut);
	const segments = path.split('/');
	const file = segments.pop();
	if (file === undefined || file === '' || file === '.' || file === '..') return undefined;
	const resolved: string[] = [];
	for (const segment of segments) {
		if (segment === '.') continue;
		if (segment === '..') {
			if (resolved.length === 0) return undefined;
			resolved.pop();
		} else {
			resolved.push(segment);
		}
	}
	resolved.push(file);
	return `${resolved.join('/')}${suffix}`;
}
