/**
 * @fileoverview The checks a remote avatar must pass before the hosted server copies it ([#2774], the approach in
 * `docs/phases/3-identity/remote-avatars.md`). A person's `image` is a URL their sign-in provider gave (OIDC's
 * `picture`) or one they set through `/update-user` and `account-update`, and `member-list` hands it to every member.
 * The approach is a proxy that imports: the server fetches the image once, when it is set, and serves the copy from its
 * own origin, so no member's browser reaches the image's host and the shell's `img-src 'self' data:` stays as it is.
 *
 * These are the pure checks of that import, held by fixtures before any route, fetch or policy uses them: the URL, the
 * address its host resolves to (checked on every connection, redirects included, so a DNS answer cannot move the
 * fetch inside), and the bytes. Each refusal names why, so the import can log it; what the person sees is their
 * initials, which `chrome/src/identity/avatar.ts` derives.
 *
 * [#2774]: https://github.com/lushly-dev/afd/issues/2774
 */

import { isIP } from 'node:net';

/** The longest `image` the kernel's `account-update` accepts (`member-commands.ts`). */
export const AVATAR_URL_MAX = 2048;

/** The most bytes the import reads; a larger image is refused, never cut. */
export const AVATAR_BYTES_MAX = 256 * 1024;

/** The raster types the import keeps. SVG is refused: it is a document that can carry script and outside references. */
export type AvatarType = 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp';

/** A check's answer: what passed, or why it did not. */
export type AvatarCheck<T> = { ok: true; value: T } | { ok: false; reason: string };

const refuse = (reason: string): { ok: false; reason: string } => ({ ok: false, reason });

/**
 * The URL an import may fetch: `https:` on the default port, a host name rather than an address, no user name or
 * password. A host name is still resolved and each address checked by {@link avatarAddressCheck} at connection.
 */
export function avatarUrlCheck(raw: string): AvatarCheck<URL> {
	if (raw.length === 0 || raw.length > AVATAR_URL_MAX)
		return refuse(`it is not 1 to ${AVATAR_URL_MAX} characters`);
	let url: URL;
	try {
		url = new URL(raw);
	} catch {
		return refuse('it is not an absolute URL');
	}
	if (url.protocol !== 'https:') return refuse(`its scheme is ${url.protocol}, not https:`);
	if (url.username || url.password) return refuse('it carries a user name or password');
	if (url.port !== '') return refuse(`it names port ${url.port}`);
	// One trailing dot is the same name, fully qualified: `localhost.` is `localhost`.
	const host = url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '');
	if (isIP(host) !== 0) return refuse('its host is an address, not a name');
	if (
		host.split('.').some((label) => label === '') ||
		!host.includes('.') ||
		host.endsWith('.localhost') ||
		host === 'localhost'
	)
		return refuse('its host is not a public name');
	return { ok: true, value: url };
}

const v4 = (address: string): number[] => address.split('.').map(Number);

/** Whether an IPv4 address is outside the public internet (RFC 6890's special-purpose ranges). */
function v4Special(address: string): boolean {
	const [a = 0, b = 0, c = 0] = v4(address);
	return (
		a === 0 || // this network
		a === 10 || // private
		a === 127 || // loopback
		(a === 100 && b >= 64 && b <= 127) || // shared address space (CGNAT)
		(a === 169 && b === 254) || // link-local, cloud metadata
		(a === 172 && b >= 16 && b <= 31) || // private
		(a === 192 && b === 0 && c === 0) || // IETF protocol assignments
		(a === 192 && b === 0 && c === 2) || // documentation
		(a === 192 && b === 88 && c === 99) || // 6to4 relay anycast
		(a === 192 && b === 168) || // private
		(a === 198 && (b === 18 || b === 19)) || // benchmarking
		(a === 198 && b === 51 && c === 100) || // documentation
		(a === 203 && b === 0 && c === 113) || // documentation
		a >= 224 // multicast, reserved, broadcast
	);
}

/** The 8 groups of an IPv6 address, as numbers; an embedded IPv4 tail fills the last two. */
function v6Groups(address: string): number[] {
	let text = address.toLowerCase();
	const tail = text.match(/(\d+\.\d+\.\d+\.\d+)$/)?.[1];
	if (tail) {
		const [a = 0, b = 0, c = 0, d = 0] = v4(tail);
		text = `${text.slice(0, -tail.length)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
	}
	const [head = '', rest] = text.split('::');
	const left = head ? head.split(':') : [];
	const right = rest === undefined ? [] : rest ? rest.split(':') : [];
	const fill = rest === undefined ? [] : Array(8 - left.length - right.length).fill('0');
	return [...left, ...fill, ...right].map((group) => Number.parseInt(group, 16));
}

/**
 * Whether the import may connect to `address`, an address the host name resolved to: a public unicast address only.
 * IPv4's special-purpose ranges are refused: loopback, private, link-local (the cloud metadata service at
 * 169.254.169.254 among them), CGNAT, multicast, documentation and the rest. IPv6 is an allow-list: global unicast
 * (`2000::/3`) only, without the IETF's protocol assignments (`2001::/23`: Teredo, benchmarking and others), the
 * documentation prefixes and 6to4, so every mapped, translated, compatible, local and multicast form is refused.
 */
export function avatarAddressCheck(address: string): AvatarCheck<string> {
	const family = isIP(address);
	if (family === 4)
		return v4Special(address)
			? refuse(`${address} is not a public address`)
			: { ok: true, value: address };
	if (family !== 6) return refuse(`${address} is not an address`);
	const g = v6Groups(address);
	const first = g[0] ?? 0;
	const special =
		(first & 0xe000) !== 0x2000 || // outside global unicast, 2000::/3
		(first === 0x2001 && (g[1] ?? 0) < 0x0200) || // IETF protocol assignments, 2001::/23
		(first === 0x2001 && g[1] === 0x0db8) || // documentation
		(first === 0x3fff && (g[1] ?? 0) < 0x1000) || // documentation, 3fff::/20 (RFC 9637)
		first === 0x2002; // 6to4, which embeds any IPv4 address
	return special ? refuse(`${address} is not a public address`) : { ok: true, value: address };
}

const starts = (bytes: Uint8Array, at: number, sig: number[]): boolean =>
	sig.every((byte, index) => bytes[at + index] === byte);

/** The raster type `bytes` begin with, or `undefined`: the bytes decide, never the header. */
function sniff(bytes: Uint8Array): AvatarType | undefined {
	if (starts(bytes, 0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'image/png';
	if (starts(bytes, 0, [0xff, 0xd8, 0xff])) return 'image/jpeg';
	if (
		starts(bytes, 0, [0x47, 0x49, 0x46, 0x38]) &&
		(bytes[4] === 0x37 || bytes[4] === 0x39) &&
		bytes[5] === 0x61
	)
		return 'image/gif';
	if (starts(bytes, 0, [0x52, 0x49, 0x46, 0x46]) && starts(bytes, 8, [0x57, 0x45, 0x42, 0x50]))
		return 'image/webp';
	return undefined;
}

/**
 * The bytes an import keeps, with the type it serves them as: a PNG, JPEG, GIF or WebP of at most
 * {@link AVATAR_BYTES_MAX}, whose `Content-Type` (its media type, parameters ignored) names the type its bytes begin
 * with. SVG, HTML, an empty body and a type the bytes contradict are refused.
 */
export function avatarBytesCheck(
	bytes: Uint8Array,
	contentType: string | null
): AvatarCheck<AvatarType> {
	if (bytes.length === 0) return refuse('it is empty');
	if (bytes.length > AVATAR_BYTES_MAX) return refuse(`it is more than ${AVATAR_BYTES_MAX} bytes`);
	const declared = (contentType ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
	const sniffed = sniff(bytes);
	if (!sniffed)
		return refuse(`its bytes are not a PNG, JPEG, GIF or WebP (declared ${declared || 'no type'})`);
	if (declared !== sniffed)
		return refuse(`it is declared ${declared || 'no type'} but its bytes are ${sniffed}`);
	return { ok: true, value: sniffed };
}
