import { readdirSync, readFileSync } from 'node:fs';
import { chmod, mkdir, rm, writeFile } from 'node:fs/promises';
import { type AddressInfo, createServer as createNetServer } from 'node:net';
import { networkInterfaces } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import config from '../vitest.config.js';
import {
	bindFreeDevPort,
	claimDataDirectory,
	createMailSink,
	DEV_PORT_MAX,
	DEV_PORT_MIN,
	ensureAuthSecret,
	ensureCertificate,
	localhostV6Answers,
	localhostV6Taken,
	MAIL_FILE,
	readDevPorts,
	readMail,
	spkiOf,
	writeDevPorts,
} from './dev-files.js';
import { HostError } from './errors.js';
import { createHostServer } from './internal.js';
import { resolveSecrets } from './secrets.js';
import { bandPortAfter, DEV_PORT_BANDS, devPortBand, WORKER_PORT_BAND } from './test-setup.js';
import { expectMode, loosen, serverConfig, temporaryDirectory } from './test-support.js';
import { devPortPickForTests } from './testing-only.js';

/** Whether this host has an IPv6 loopback to hold a port on: the `[::1]` cases need one (#3828). */
const V6 = Object.values(networkInterfaces())
	.flat()
	.some((address) => address?.address === '::1');

/** On a host with no IPv6 loopback, the `[::1]` cases hold what is left of #3828: nothing there is taken. */
async function noLoopbackV6(): Promise<void> {
	expect(await localhostV6Taken(DEV_PORT_MIN)).toBe(false);
}

describe("the development profile's files (5.1)", () => {
	it('makes the certificate once, 0600 in a 0700 directory, and reuses it', async () => {
		const data = await temporaryDirectory();
		const first = await ensureCertificate(data);
		expectMode(join(data, 'tls'), 0o700);
		expectMode(first.certificate, 0o600);
		expectMode(first.key, 0o600);
		expect(first.spki).toBe(spkiOf(readFileSync(first.certificate)));
		const second = await ensureCertificate(data);
		expect(second.spki).toBe(first.spki);
		expect(readFileSync(second.certificate, 'utf8')).toBe(readFileSync(first.certificate, 'utf8'));
	});

	it('makes a new certificate when the one there cannot be read as one', async () => {
		const data = await temporaryDirectory();
		const first = await ensureCertificate(data);
		await writeFile(first.certificate, 'not a certificate');
		const second = await ensureCertificate(data);
		expect(readFileSync(second.certificate, 'utf8')).toContain('BEGIN CERTIFICATE');
		expect(second.spki).not.toBe(first.spki);
	});

	it('makes the auth secret once, 32 random bytes as base64url, and keeps it', async () => {
		const data = await temporaryDirectory();
		const path = await ensureAuthSecret(data);
		const secret = readFileSync(path, 'utf8');
		expect(secret.trim()).toMatch(/^[A-Za-z0-9_-]{43}$/);
		expect(Buffer.from(secret.trim(), 'base64url')).toHaveLength(32);
		expectMode(path, 0o600);
		await ensureAuthSecret(data);
		expect(readFileSync(path, 'utf8')).toBe(secret);
	});

	it('P6-H7: never re-modes a loosened auth secret or TLS key, so the host refuses each as HOST_SECRET_PERMISSIONS', async () => {
		const data = join(await temporaryDirectory(), 'data');
		await mkdir(data, { mode: 0o700 });
		const secret = await ensureAuthSecret(data);
		const { certificate, key } = await ensureCertificate(data);
		const server = serverConfig(data, {
			auth: { secret_file: secret },
			tls: { cert_file: certificate, key_file: key },
		});
		expect(resolveSecrets(server).refusals).toEqual([]);
		for (const path of [secret, key]) {
			await chmod(path, 0o644);
			// Windows keeps no mode bits: there a group or other bit is a grant to BUILTIN\Users.
			if (process.platform === 'win32') loosen(path);
		}
		await ensureAuthSecret(data);
		await ensureCertificate(data);
		expectMode(secret, 0o644);
		expectMode(key, 0o644);
		expect(
			resolveSecrets(server).refusals.map(({ code, key: named }) => `${code} ${named}`)
		).toEqual(['HOST_SECRET_PERMISSIONS auth', 'HOST_SECRET_PERMISSIONS tls.key_file']);
	});

	it('P6-H7: refuses to renew a certificate whose loosened key it would replace, as HOST_SECRET_PERMISSIONS', async () => {
		for (const renewal of ['missing', 'unreadable'] as const) {
			const data = join(await temporaryDirectory(), 'data');
			await mkdir(data, { mode: 0o700 });
			const { certificate, key } = await ensureCertificate(data);
			const held = readFileSync(key, 'utf8');
			await chmod(key, 0o644);
			if (process.platform === 'win32') loosen(key);
			if (renewal === 'missing') await rm(certificate);
			else await writeFile(certificate, 'not a certificate');
			const refused = await ensureCertificate(data).catch((cause: unknown) => cause);
			expect(refused, renewal).toBeInstanceOf(HostError);
			expect(
				(refused as HostError).refusals.map(({ code, key: named }) => `${code} ${named}`),
				renewal
			).toEqual(['HOST_SECRET_PERMISSIONS tls.key_file']);
			// Neither replaced nor tightened: the key is as it was left.
			expect(readFileSync(key, 'utf8'), renewal).toBe(held);
			expectMode(key, 0o644);
		}
	});

	it('reuses a valid certificate loosened to 0644, made 0600 again with its fingerprint unchanged', async () => {
		const data = await temporaryDirectory();
		const first = await ensureCertificate(data);
		await chmod(first.certificate, 0o644);
		const second = await ensureCertificate(data);
		expectMode(second.certificate, 0o600);
		expect(second.spki).toBe(first.spki);
		expect(readFileSync(second.certificate, 'utf8')).toBe(readFileSync(first.certificate, 'utf8'));
	});

	it('makes the auth secret and the TLS key exactly 0600 under a restrictive umask', async () => {
		const data = await temporaryDirectory();
		const before = process.umask(0o477);
		try {
			const secret = await ensureAuthSecret(data);
			const { certificate, key } = await ensureCertificate(data);
			expectMode(secret, 0o600);
			expectMode(certificate, 0o600);
			expectMode(key, 0o600);
		} finally {
			process.umask(before);
		}
	});

	it('keeps mail in mail.jsonl, 0600, one line a message, and drops a line cut short', async () => {
		const data = await temporaryDirectory();
		expect(await readMail(data)).toEqual([]);
		const sink = await createMailSink(data);
		expect(sink.path).toBe(join(data, MAIL_FILE));
		expectMode(sink.path, 0o600);
		await sink.send({ to: 'a@example.com', subject: 'Join', text: 'link one' });
		await sink.send({ to: 'b@example.com', subject: 'Recover', text: 'link two' });
		await writeFile(sink.path, `${readFileSync(sink.path, 'utf8')}{"to":"c@exa`);
		expect((await readMail(data)).map(({ to, subject }) => [to, subject])).toEqual([
			['a@example.com', 'Join'],
			['b@example.com', 'Recover'],
		]);
		// A second sink keeps what is there.
		await createMailSink(data);
		expect(await readMail(data)).toHaveLength(2);
	});

	it("reads and writes dev.json's ports, and reads nothing from a file that is not them", async () => {
		const data = await temporaryDirectory();
		expect(readDevPorts(data)).toBeNull();
		await writeDevPorts(data, { port: 8443 });
		expect(readDevPorts(data)).toEqual({ port: 8443 });
		expectMode(join(data, 'dev.json'), 0o600);
		await writeDevPorts(data, { port: 8443, sandboxPort: 8444 });
		expect(readDevPorts(data)).toEqual({ port: 8443, sandboxPort: 8444 });
	});

	it('finds a listener on [::1] by connecting to it, and none once it is closed (#3828)', async () => {
		if (!V6) return noLoopbackV6();
		const listener = createNetServer();
		await new Promise<void>((done) =>
			listener.listen({ host: '::1', port: 0, ipv6Only: true }, done)
		);
		const port = (listener.address() as AddressInfo).port;
		try {
			expect(await localhostV6Answers(port)).toBe(true);
		} finally {
			await new Promise<void>((done) => listener.close(() => done()));
		}
		expect(await localhostV6Answers(port)).toBe(false);
	});

	it('finds a wildcard [::] holder as well as one on [::1], and nothing on a free port (#3828)', async () => {
		if (!V6) return noLoopbackV6();
		const wildcard = createNetServer();
		await new Promise<void>((done) =>
			wildcard.listen({ host: '::', port: 0, ipv6Only: true }, done)
		);
		const held = (wildcard.address() as AddressInfo).port;
		try {
			expect(await localhostV6Taken(held)).toBe(true);
		} finally {
			await new Promise<void>((done) => wildcard.close(() => done()));
		}
		expect(await localhostV6Taken(held)).toBe(false);
	});

	it("skips a candidate held on [::1] only when picking the shell's port (#3828)", async () => {
		if (!V6) return noLoopbackV6();
		const blocker = createNetServer();
		await new Promise<void>((done) =>
			blocker.listen({ host: '::1', port: 0, ipv6Only: true }, done)
		);
		const held = (blocker.address() as AddressInfo).port;
		const shell = createHostServer();
		const sandbox = createHostServer();
		try {
			expect(await localhostV6Taken(held)).toBe(true);
			let picks = 0;
			const port = await bindFreeDevPort(shell, {
				localhost: true,
				pick: () => (picks++ === 0 ? held : bandPortAfter(WORKER_PORT_BAND.low, picks)),
			});
			expect(port).not.toBe(held);
			expect(await localhostV6Taken(port)).toBe(false);
			// The sandbox's origin is `127.0.0.1`, so a port held on `[::1]` alone is still its to take.
			expect(await bindFreeDevPort(sandbox, { pick: () => held })).toBe(held);
		} finally {
			await Promise.all(
				[blocker, shell, sandbox].map(
					(server) =>
						new Promise<void>((done) => (server.listening ? server.close(() => done()) : done()))
				)
			);
		}
	});

	it('binds new dev ports outside the OS ephemeral range and desktop plugin band, skipping busy ports (#3823)', async () => {
		expect(DEV_PORT_MIN).toBeGreaterThan(17_999);
		expect(DEV_PORT_MAX).toBeLessThan(32_768);
		const first = createHostServer();
		const second = createHostServer();
		const third = createHostServer();
		try {
			const portA = await bindFreeDevPort(first);
			expect(portA).toBeGreaterThanOrEqual(DEV_PORT_MIN);
			expect(portA).toBeLessThanOrEqual(DEV_PORT_MAX);
			// Skips an occupied candidate port and binds the next free one.
			let picks = 0;
			const portB = await bindFreeDevPort(second, {
				pick: () => bandPortAfter(portA, picks++),
			});
			expect(portB).toBeGreaterThanOrEqual(DEV_PORT_MIN);
			expect(portB).toBeLessThanOrEqual(DEV_PORT_MAX);
			expect(portB).not.toBe(portA);
			// Falls back to port 0 when every candidate is occupied.
			const portC = await bindFreeDevPort(third, { pick: () => portA });
			expect(portC).toBeGreaterThan(0);
			expect(portC).not.toBe(portA);
		} finally {
			await Promise.all(
				[first, second, third].map(
					(server) =>
						new Promise<void>((done) => (server.listening ? server.close(() => done()) : done()))
				)
			);
		}
	});

	it("draws a new dev port from this worker's own band of the range, so no other worker takes a recorded one (#4491)", () => {
		const pick = devPortPickForTests();
		expect(pick).toBeDefined();
		const drawn = Array.from({ length: 500 }, () => pick?.() ?? 0);
		const low = Math.min(...drawn);
		const high = Math.max(...drawn);
		expect(low).toBeGreaterThanOrEqual(DEV_PORT_MIN);
		expect(high).toBeLessThanOrEqual(DEV_PORT_MAX);
		expect(low).toBeGreaterThanOrEqual(WORKER_PORT_BAND.low);
		expect(high).toBeLessThan(WORKER_PORT_BAND.high);
	});

	it('gives every worker the configuration allows a band of its own, and refuses one more (#4491)', () => {
		const bands = Array.from({ length: DEV_PORT_BANDS }, (_, index) => devPortBand(index + 1));
		for (const [index, band] of bands.entries()) {
			expect(band.low).toBeGreaterThanOrEqual(DEV_PORT_MIN);
			expect(band.high - 1).toBeLessThanOrEqual(DEV_PORT_MAX);
			if (index > 0) expect(band.low).toBeGreaterThanOrEqual(bands[index - 1]?.high ?? 0);
		}
		expect(() => devPortBand(DEV_PORT_BANDS + 1)).toThrow(/no port band/);
		expect(config.test?.maxWorkers).toBe(DEV_PORT_BANDS);
	});

	it.each([
		['not JSON', 'not json'],
		['a port as a string', '{"port":"8443"}'],
		['port 0', '{"port":0}'],
		['a port past 65535', '{"port":70000}'],
		['a sandbox port out of range', '{"port":8443,"sandboxPort":-1}'],
		['an array', '[8443]'],
	])('refuses a dev.json holding %s, rather than reading it as missing', async (_name, text) => {
		const data = await temporaryDirectory();
		await writeFile(join(data, 'dev.json'), text);
		expect(() => readDevPorts(data)).toThrow(HostError);
		try {
			readDevPorts(data);
		} catch (cause) {
			expect((cause as HostError).code).toBe('HOST_CONFIG_INVALID');
			expect((cause as HostError).refusals[0]?.key).toBe(join(data, 'dev.json'));
		}
	});

	it("takes a data directory that is missing, empty, or already the profile's, and makes it 0700", async () => {
		const root = await temporaryDirectory();
		await claimDataDirectory(join(root, 'missing'));
		expectMode(join(root, 'missing'), 0o700);
		for (const [name, file, text] of [
			['empty', undefined, undefined],
			['recorded', 'dev.json', '{"port":8443}'],
			['ignored', '.gitignore', '*\n'],
			['ignored-bare', '.gitignore', '*'],
		] as const) {
			const directory = join(root, name);
			await mkdir(directory, { mode: 0o755 });
			await chmod(directory, 0o755);
			if (file) await writeFile(join(directory, file), text as string);
			await claimDataDirectory(directory);
			expectMode(directory, 0o700, name);
		}
	});

	it("refuses a directory of someone else's, or a file, and leaves it as it was", async () => {
		const root = await temporaryDirectory();
		const theirs = join(root, 'theirs');
		await mkdir(theirs, { mode: 0o755 });
		await chmod(theirs, 0o755);
		await writeFile(join(theirs, 'notes.txt'), 'mine');
		await writeFile(join(theirs, '.gitignore'), 'node_modules\n');
		await expect(claimDataDirectory(theirs)).rejects.toMatchObject({ code: 'HOST_CONFIG_INVALID' });
		expectMode(theirs, 0o755);
		expect(readdirSync(theirs).sort()).toEqual(['.gitignore', 'notes.txt']);
		await writeFile(join(root, 'file'), 'x');
		await expect(claimDataDirectory(join(root, 'file'))).rejects.toMatchObject({
			code: 'HOST_CONFIG_INVALID',
		});
	});

	it('names openssl, with a suggestion, when it is not on PATH', async () => {
		const data = await temporaryDirectory();
		const path = process.env.PATH;
		process.env.PATH = '';
		try {
			await expect(ensureCertificate(data)).rejects.toMatchObject({
				code: 'HOST_CONFIG_INVALID',
				refusals: [
					expect.objectContaining({
						key: 'openssl',
						suggestion: expect.stringContaining('OpenSSL'),
					}),
				],
			});
		} finally {
			process.env.PATH = path;
		}
	});
});
