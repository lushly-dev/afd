/**
 * `loam copilot key set` against the real platform (#3576, from phase 5's step 2): the key written through this
 * machine's own keychain tool and read back by that tool, and the key read from a real terminal in raw mode with
 * nothing echoed. `test:live` runs this file, never the default suite: it writes to the user's keychain and needs a
 * terminal device. CI runs it in the macOS desktop job (`security`, the login keychain) and in the Linux desktop job,
 * inside a D-Bus session with an unlocked gnome-keyring (`secret-tool`). Off those platforms, or with the keychain
 * locked or missing, it fails: a live check that skips proves nothing. The raw-mode case spawns the built
 * `dist/copilot-key.js` under a pseudo-terminal from Python's `pty`, so it needs `pnpm build` first.
 */

import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { systemKeychain } from './copilot-key.js';
import { temporaryDirectory } from './test-support.js';

const platform = process.platform;
const built = join(dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'copilot-key.js');

/** The entry as the platform's own tool reads it back, or `undefined` when it holds none. */
function lookup(service: string, account: string): string | undefined {
	const result =
		platform === 'darwin'
			? spawnSync(
					'/usr/bin/security',
					['find-generic-password', '-s', service, '-a', account, '-w'],
					{
						encoding: 'utf8',
					}
				)
			: spawnSync('secret-tool', ['lookup', 'service', service, 'account', account], {
					encoding: 'utf8',
				});
	if (result.error) throw result.error;
	if (result.status !== 0) return undefined;
	return result.stdout.replace(/\r?\n$/, '');
}

function remove(service: string, account: string): void {
	if (platform === 'darwin') {
		spawnSync('/usr/bin/security', ['delete-generic-password', '-s', service, '-a', account], {
			stdio: 'ignore',
		});
	} else {
		spawnSync('secret-tool', ['clear', 'service', service, 'account', account], {
			stdio: 'ignore',
		});
	}
}

describe('copilot key set on the real platform (#3576)', () => {
	const written: Array<[string, string]> = [];
	afterEach(() => {
		for (const [service, account] of written.splice(0)) remove(service, account);
	});

	it('runs on macOS or Linux, where the live checks mean something', () => {
		expect(['darwin', 'linux']).toContain(platform);
	});

	it("writes, replaces and reads back the key through the platform's own keychain tool", async () => {
		const service = `loam-live-${randomBytes(6).toString('hex')}`;
		const account = 'copilot';
		written.push([service, account]);
		expect(lookup(service, account)).toBeUndefined();

		const keychain = systemKeychain();
		await keychain.set(service, account, 'sk-live-first-0123456789');
		expect(lookup(service, account)).toBe('sk-live-first-0123456789');
		// `set` replaces any entry there: one entry, the new key.
		await keychain.set(service, account, 'sk-live-second-abcdefgh');
		expect(lookup(service, account)).toBe('sk-live-second-abcdefgh');
		remove(service, account);
		expect(lookup(service, account)).toBeUndefined();
	});

	/**
	 * Runs `readSecretFromTerminal` from the build in a child whose standard input, output and error are a
	 * pseudo-terminal, types `keys` once the read has put the terminal in raw mode, and returns what the terminal
	 * showed and what the read returned.
	 */
	async function readAtTerminal(keys: string): Promise<{ screen: string; result: unknown }> {
		expect(
			existsSync(built),
			`${built} is missing: run \`pnpm -F @lushly-dev/loam-cli build\``
		).toBe(true);
		const dir = await temporaryDirectory();
		const resultFile = join(dir, 'result.json');
		const child = join(dir, 'child.mjs');
		// The promise's executor sets raw mode before `readSecretFromTerminal` returns, so the marker after the
		// call means the terminal no longer echoes.
		await writeFile(
			child,
			`import { writeFileSync } from 'node:fs';
import { readSecretFromTerminal } from ${JSON.stringify(pathToFileURL(built).href)};
const read = readSecretFromTerminal('Key: ');
process.stderr.write('<raw>');
let result;
try { result = { ok: await read }; } catch (error) { result = { error: String(error.message) }; }
writeFileSync(${JSON.stringify(resultFile)}, JSON.stringify(result));
process.exit(0);
`
		);
		const driver = join(dir, 'driver.py');
		await writeFile(
			driver,
			`import os, pty, select, signal, sys, time
keys = sys.stdin.buffer.read()
pid, fd = pty.fork()
if pid == 0:
    os.execvp(sys.argv[1], sys.argv[1:])
screen = b''
sent = False
deadline = time.time() + 20
while time.time() < deadline:
    ready, _, _ = select.select([fd], [], [], 0.1)
    if fd in ready:
        try:
            chunk = os.read(fd, 4096)
        except OSError:
            break
        if not chunk:
            break
        screen += chunk
    if not sent and b'<raw>' in screen:
        os.write(fd, keys)
        sent = True
else:
    # The child never finished: kill it rather than wait on a read that will not end.
    os.kill(pid, signal.SIGKILL)
_, status = os.waitpid(pid, 0)
sys.stdout.buffer.write(screen)
sys.stdout.buffer.flush()
sys.exit(os.waitstatus_to_exitcode(status))
`
		);
		const screen = await new Promise<string>((resolve, reject) => {
			const python = spawn('python3', ['-I', driver, process.execPath, child], {
				stdio: ['pipe', 'pipe', 'inherit'],
			});
			let out = '';
			python.stdout.setEncoding('utf8');
			python.stdout.on('data', (chunk: string) => {
				out += chunk;
			});
			python.on('error', reject);
			// `close`, not `exit`: every byte of the driver's output has been read.
			python.on('close', (code) =>
				code === 0 ? resolve(out) : reject(new Error(`pty driver exited ${code}: ${out}`))
			);
			python.stdin.end(keys);
		});
		return { screen, result: JSON.parse(await readFile(resultFile, 'utf8')) };
	}

	it('reads the key at a real terminal in raw mode, echoing none of it and honouring backspace', async () => {
		const { screen, result } = await readAtTerminal('sk-live-typedX\u007fkey\r');
		expect(result).toEqual({ ok: 'sk-live-typedkey' });
		expect(screen).toContain('Key: ');
		expect(screen).not.toContain('sk-live');
		expect(screen).not.toContain('typed');
	});

	it('ends the read on Ctrl+C with nothing kept or echoed', async () => {
		const { screen, result } = await readAtTerminal('sk-live-abandoned\u0003');
		expect(result).toEqual({ error: 'Cancelled' });
		expect(screen).toContain('Key: ');
		expect(screen).not.toContain('abandoned');
	});
});
