/**
 * #2774's acceptance cases for the import's checks (`docs/phases/3-identity/remote-avatars.md`, A1 to A3), on local
 * fixtures: no network, no provider. Each refused source is one the approach names; the person sees initials for it.
 */

import { describe, expect, it } from 'vitest';
import {
	AVATAR_BYTES_MAX,
	avatarAddressCheck,
	avatarBytesCheck,
	avatarUrlCheck,
} from './avatar.js';

const bytes = (...values: number[]): Uint8Array => Uint8Array.from(values);
const text = (value: string): Uint8Array => new TextEncoder().encode(value);
const PNG = bytes(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13);
const JPEG = bytes(0xff, 0xd8, 0xff, 0xe0, 0, 16);
const GIF = text('GIF89a\x01\x00');
const WEBP = text('RIFF\x10\x00\x00\x00WEBPVP8 ');

describe('#2774 A1: the URL an import may fetch', () => {
	it.each([
		'https://lh3.googleusercontent.com/a/abc=s96-c',
		'https://avatars.example.com/u/42?size=96',
		'https://xn--bcher-kva.example/me.png',
		'https://avatars.example.com./me.png',
	])('accepts %s', (raw) => {
		expect(avatarUrlCheck(raw)).toMatchObject({ ok: true });
	});

	it.each([
		['', 'characters'],
		[`https://a.example/${'x'.repeat(2048)}`, 'characters'],
		['/loam/avatar/u1', 'absolute'],
		['not a url', 'absolute'],
		['http://avatars.example.com/me.png', 'http:'],
		['javascript:alert(1)', 'javascript:'],
		['data:image/svg+xml,<svg onload=alert(1)>', 'data:'],
		['file:///etc/passwd', 'file:'],
		['https://bea:secret@avatars.example.com/me.png', 'password'],
		['https://avatars.example.com:8443/me.png', 'port 8443'],
		['https://127.0.0.1/me.png', 'address'],
		['https://169.254.169.254/latest/meta-data/', 'address'],
		['https://[::1]/me.png', 'address'],
		['https://2130706433/me.png', 'address'],
		['https://localhost/me.png', 'public name'],
		['https://host.localhost/me.png', 'public name'],
		['https://intranet/me.png', 'public name'],
		['https://localhost./me.png', 'public name'],
		['https://foo.localhost./me.png', 'public name'],
		['https://intranet./me.png', 'public name'],
		['https://localhost../me.png', 'public name'],
		['https://intranet../me.png', 'public name'],
		['https://a..example/me.png', 'public name'],
	])('refuses %j, naming why', (raw, why) => {
		const check = avatarUrlCheck(raw);
		expect(check.ok).toBe(false);
		expect(check.ok ? '' : check.reason).toContain(why);
	});
});

describe('#2774 A2: the address a resolved host may be reached at', () => {
	it.each(['8.8.8.8', '142.250.72.14', '2607:f8b0:4005:80b::2001', '2a00:1450:4001:82a::200e'])(
		'accepts the public address %s',
		(address) => {
			expect(avatarAddressCheck(address)).toEqual({ ok: true, value: address });
		}
	);

	it.each([
		'0.0.0.0',
		'10.1.2.3',
		'100.64.0.1',
		'127.0.0.1',
		'169.254.169.254',
		'172.16.0.1',
		'172.31.255.255',
		'192.0.0.8',
		'192.0.2.1',
		'192.168.1.1',
		'198.18.0.1',
		'198.51.100.7',
		'203.0.113.9',
		'224.0.0.1',
		'255.255.255.255',
		'::',
		'::1',
		'::127.0.0.1',
		'::ffff:127.0.0.1',
		'::ffff:8.8.8.8',
		'::ffff:7f00:1',
		'fc00::1',
		'fd12:3456::1',
		'fe80::1',
		'ff02::1',
		'2001:db8::1',
		'64:ff9b::a9fe:a9fe',
		'2002:a9fe:a9fe::1',
		'2001:0:4136:e378::1',
		'2001:1::1',
		'2001:2::1',
		'::ffff:0:7f00:1',
		'3fff::1',
		'fec0::1',
		'100::1',
		'5f00::1',
		'1fff:ffff::1',
		'4000::1',
		'192.88.99.1',
		'avatars.example.com',
	])('refuses %s', (address) => {
		expect(avatarAddressCheck(address)).toMatchObject({ ok: false });
	});

	it('accepts the edges just outside a refused range', () => {
		for (const address of [
			'172.15.255.255',
			'172.32.0.1',
			'100.63.255.255',
			'100.128.0.1',
			'169.253.0.1',
			'192.88.98.1',
			'2000::1',
			'2001:200::1',
			'2001:db9::1',
			'3fef:ffff::1',
			'3ff0::1',
			'3fff:1000::1',
		])
			expect(avatarAddressCheck(address)).toMatchObject({ ok: true });
	});

	it('refuses deployment-configured network-specific NAT64 IPv6 prefixes and fails closed on invalid prefixes', () => {
		const nat64 = ['2607:f8b0:4005:80b::/64'];
		expect(
			avatarAddressCheck('2607:f8b0:4005:80b::2001', { blockedPrefixes: nat64 })
		).toMatchObject({ ok: false });
		expect(
			avatarAddressCheck('2607:f8b0:4005:80c::2001', { blockedPrefixes: nat64 })
		).toMatchObject({ ok: true });

		// Equivalent dotted-IPv4 and hex IPv6 tails match the same blocked prefixes (both directions).
		const hexTailPrefix = ['2607:f8b0:4005:80b::a9fe:0/112'];
		expect(
			avatarAddressCheck('2607:f8b0:4005:80b::169.254.169.254', { blockedPrefixes: hexTailPrefix })
		).toMatchObject({ ok: false });
		expect(
			avatarAddressCheck('2607:f8b0:4005:80b:0:0:169.254.169.254', {
				blockedPrefixes: hexTailPrefix,
			})
		).toMatchObject({ ok: false });
		expect(
			avatarAddressCheck('2607:f8b0:4005:80b::a9fe:a9fe', { blockedPrefixes: hexTailPrefix })
		).toMatchObject({ ok: false });
		expect(
			avatarAddressCheck('2607:f8b0:4005:80b::169.253.0.1', { blockedPrefixes: hexTailPrefix })
		).toMatchObject({ ok: true });

		const dottedTailPrefix = ['2607:f8b0:4005:80b::10.0.0.0/120'];
		expect(
			avatarAddressCheck('2607:f8b0:4005:80b::a00:1', { blockedPrefixes: dottedTailPrefix })
		).toMatchObject({ ok: false });
		expect(
			avatarAddressCheck('2607:f8b0:4005:80b::10.0.0.1', { blockedPrefixes: dottedTailPrefix })
		).toMatchObject({ ok: false });
		expect(
			avatarAddressCheck('2607:f8b0:4005:80b::a01:1', { blockedPrefixes: dottedTailPrefix })
		).toMatchObject({ ok: true });
		expect(
			avatarAddressCheck('2607:f8b0:4005:80b::10.1.0.1', { blockedPrefixes: dottedTailPrefix })
		).toMatchObject({ ok: true });

		// Boundary prefix lengths (/0 and /128).
		expect(
			avatarAddressCheck('2607:f8b0:4005:80c::2001', { blockedPrefixes: ['::/0'] })
		).toMatchObject({ ok: false });
		expect(
			avatarAddressCheck('2607:f8b0:4005:80c::2001', {
				blockedPrefixes: ['2607:f8b0:4005:80c::2001/128'],
			})
		).toMatchObject({ ok: false });
		expect(
			avatarAddressCheck('2607:f8b0:4005:80c::2002', {
				blockedPrefixes: ['2607:f8b0:4005:80c::2001/128'],
			})
		).toMatchObject({ ok: true });

		// Invalid addresses and invalid prefixes (including malformed dotted tails) fail closed.
		for (const badAddress of [
			'2607:f8b0:4005:80b::999.0.0.1',
			'2607:f8b0:4005:80b::10.0.0',
			`2607:f8b0:4005:80b::${'0'.repeat(64)}.1`,
		])
			expect(avatarAddressCheck(badAddress)).toMatchObject({ ok: false });

		for (const badPrefix of [
			'not-a-prefix',
			'2607:f8b0:4005:80b::999.0.0.1/128',
			'2607:f8b0:4005:80b::10.0.0/120',
			'2607:f8b0:4005:80b::10.0.0.0/129',
			`2607:f8b0:4005:80b::${'0'.repeat(64)}.1/128`,
		])
			expect(
				avatarAddressCheck('2607:f8b0:4005:80c::2001', { blockedPrefixes: [badPrefix] })
			).toMatchObject({ ok: false });
	});

	it('refuses scoped IPv6 addresses and prefixes carrying RFC 4007 zone IDs', () => {
		const nat64 = ['2607:f8b0:4005:80b::/64'];
		for (const scopedAddress of [
			'2607:f8b0:4005:80b::1%eth0',
			'2607:f8b0:4005:80b::%eth0',
			'2607:f8b0:4005:80b:0:0:169.254.169.254%eth0',
			'2000::1%1:2:3:4:5:6:7:8',
		]) {
			expect(avatarAddressCheck(scopedAddress)).toMatchObject({ ok: false });
			expect(avatarAddressCheck(scopedAddress, { blockedPrefixes: nat64 })).toMatchObject({
				ok: false,
			});
		}

		for (const scopedPrefix of [
			'2607:f8b0:4005:80b::%eth0/64',
			'2607:f8b0:4005:80b:0:0:169.254.169.254%eth0/112',
		])
			expect(
				avatarAddressCheck('2607:f8b0:4005:80c::2001', { blockedPrefixes: [scopedPrefix] })
			).toMatchObject({ ok: false });
	});
});

describe('#2774 A3: the bytes an import keeps', () => {
	it.each([
		[PNG, 'image/png'],
		[JPEG, 'image/jpeg; charset=binary'],
		[GIF, 'IMAGE/GIF'],
		[WEBP, 'image/webp'],
	] as const)('keeps a raster image whose bytes match its type (%#)', (body, type) => {
		const check = avatarBytesCheck(body, type);
		expect(check).toEqual({ ok: true, value: type.split(';')[0]?.toLowerCase() });
	});

	it.each([
		[bytes(), 'image/png', 'empty'],
		[
			text('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'),
			'image/svg+xml',
			'not a PNG',
		],
		[text('<!doctype html><title>Sign in</title>'), 'image/png', 'not a PNG'],
		[text('GIF87b'), 'image/gif', 'not a PNG'],
		[text('RIFF\x10\x00\x00\x00WAVE'), 'image/webp', 'not a PNG'],
		[PNG, 'image/jpeg', 'declared image/jpeg but its bytes are image/png'],
		[PNG, 'text/html', 'declared text/html'],
		[PNG, null, 'declared no type'],
	] as const)('refuses a body that is not what it claims (%#)', (body, type, why) => {
		const check = avatarBytesCheck(body, type);
		expect(check.ok).toBe(false);
		expect(check.ok ? '' : check.reason).toContain(why);
	});

	it('refuses an image past the limit, and keeps one at it', () => {
		const at = new Uint8Array(AVATAR_BYTES_MAX);
		at.set(PNG);
		expect(avatarBytesCheck(at, 'image/png')).toMatchObject({ ok: true });
		const past = new Uint8Array(AVATAR_BYTES_MAX + 1);
		past.set(PNG);
		expect(avatarBytesCheck(past, 'image/png')).toMatchObject({ ok: false });
	});
});
