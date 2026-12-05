import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type CliIO, runCli } from './cli.js';

const directories: string[] = [];
afterEach(async () => {
	await Promise.all(
		directories.splice(0).map((path) => rm(path, { recursive: true, force: true }))
	);
});

async function project(): Promise<string> {
	const root = await realpath(await mkdtemp(join(tmpdir(), 'specimen-cli-serve-')));
	directories.push(root);
	await writeFile(join(root, 'probe.js'), "export const Probe = { render: () => 'probe' };\n");
	await writeFile(
		join(root, 'specimen.config.json'),
		JSON.stringify({
			specimens: [{ id: 'probe', title: 'Probe', module: './probe.js', exportName: 'Probe' }],
		})
	);
	return root;
}

function capture(io: Partial<CliIO> = {}) {
	const output: string[] = [];
	const errors: string[] = [];
	return {
		output,
		errors,
		results: () => output.map((line) => JSON.parse(line)),
		io: {
			stdout: (text: string) => output.push(text),
			stderr: (text: string) => errors.push(text),
			...io,
		} satisfies CliIO,
	};
}

describe('specimen serve', () => {
	it('serves the index and preview pages on 127.0.0.1 until stopped, writing one result', async () => {
		const root = await project();
		const pages: Record<string, string> = {};
		const h = capture({
			untilStopped: async () => {
				const { data } = h.results()[0];
				for (const [name, url] of Object.entries(data.pages as Record<string, string>))
					pages[name] = await (await fetch(url)).text();
			},
		});
		expect(await runCli(['serve', '--root', root], h.io)).toBe(0);
		expect(h.output).toHaveLength(1);
		const [result] = h.results();
		expect(result).toMatchObject({ success: true, data: { host: '127.0.0.1' } });
		expect(result.data.url).toBe(`http://127.0.0.1:${result.data.port}`);
		expect(pages.index).toContain('/__specimen_entry__.js');
		expect(pages.preview).toContain('/__specimen_entry__.js');
		// Stopped: the port no longer answers.
		await expect(fetch(result.data.url)).rejects.toThrow();
	});

	it('passes --port, --host, --root and --config to the bench, and reports reload failures on stderr', async () => {
		const close = vi.fn(async () => undefined);
		const serve = vi.fn(async (options: Parameters<NonNullable<CliIO['serve']>>[0]) => {
			options.onReloadError?.(new SyntaxError('Unexpected token'));
			return { url: 'http://[::1]:4100', host: '::1', port: 4100, close };
		});
		const h = capture({ serve, untilStopped: async () => undefined });
		expect(
			await runCli(
				['serve', '--port', '4100', '--host=::1', '--root', '/project', '--config', 'bench.json'],
				h.io
			)
		).toBe(0);
		expect(serve).toHaveBeenCalledWith(
			expect.objectContaining({
				// The CLI resolves --root, which on Windows puts a drive before /project (#4237).
				root: resolve('/project'),
				configFile: 'bench.json',
				port: 4100,
				host: '::1',
			})
		);
		expect(close).toHaveBeenCalledOnce();
		expect(h.results()[0].data.pages.preview).toBe('http://[::1]:4100/specimen.html');
		expect(h.errors.join('')).toContain('Kept the last catalog');
	});

	it.each([
		[['--port', '70000'], 'Option --port must be an integer from 0 to 65535'],
		[['--port', 'abc'], 'Option --port must be an integer'],
		[['--port'], 'Option --port needs a value'],
		[['--watch'], 'Unknown option for serve: --watch'],
		[['site'], 'serve expects 0 positional arguments'],
		[['--port', '1', '--port', '2'], 'was given twice'],
		[['--host='], 'Option --host needs a value'],
		[['--host', ''], 'Option --host needs a value'],
		[['--root', ' '], 'Option --root needs a value'],
	])('refuses %j without starting a bench', async (args, message) => {
		const serve = vi.fn();
		const h = capture({ serve });
		expect(await runCli(['serve', ...args], h.io)).toBe(1);
		expect(serve).not.toHaveBeenCalled();
		const [result] = h.results();
		expect(result).toMatchObject({ success: false, error: { code: 'SPECIMEN_CLI_ERROR' } });
		expect(result.error.message).toContain(message);
		expect(result.error.suggestion).toContain('specimen serve [--port N]');
	});

	it('accepts --root and --config before serve, as every command does', async () => {
		const root = await project();
		for (const args of [
			['--root', root, 'serve', '--port', '0'],
			[`--root=${root}`, '--config', 'specimen.config.json', 'serve'],
		]) {
			const h = capture({ untilStopped: async () => undefined });
			expect(await runCli(args, h.io), args.join(' ')).toBe(0);
			expect(h.results()[0]).toMatchObject({ success: true, data: { host: '127.0.0.1' } });
		}
	});

	it('names a real port in use as PORT_IN_USE, and keeps a bench error’s own code', async () => {
		const blocker = createServer();
		await new Promise<void>((done) => blocker.listen(0, '127.0.0.1', done));
		try {
			const address = blocker.address();
			if (!address || typeof address === 'string') throw new Error('No port');
			const inUse = capture();
			expect(
				await runCli(['serve', '--root', await project(), '--port', String(address.port)], inUse.io)
			).toBe(1);
			expect(inUse.results()[0].error).toMatchObject({
				code: 'PORT_IN_USE',
				message: `Port ${address.port} is already in use`,
				suggestion: expect.stringContaining('another --port'),
			});
		} finally {
			await new Promise((done) => blocker.close(done));
		}

		const missing = capture({
			serve: async () => {
				throw Object.assign(new Error('needs vite'), {
					code: 'OPTIONAL_PEER_MISSING',
					suggestion: 'Install vite',
				});
			},
		});
		expect(await runCli(['serve'], missing.io)).toBe(1);
		expect(missing.results()[0].error).toMatchObject({
			code: 'OPTIONAL_PEER_MISSING',
			suggestion: 'Install vite',
		});
	});

	it('closes the bench and fails when waiting for the stop fails', async () => {
		const close = vi.fn(async () => undefined);
		const h = capture({
			serve: async () => ({ url: 'http://127.0.0.1:4100', host: '127.0.0.1', port: 4100, close }),
			untilStopped: async () => {
				throw new Error('signal handling broke');
			},
		});
		expect(await runCli(['serve'], h.io)).toBe(1);
		expect(close).toHaveBeenCalledOnce();
		expect(h.output).toHaveLength(1);
		expect(h.errors.join('')).toContain('signal handling broke');
	});

	it('lists serve among the commands in the usage suggestion', async () => {
		const h = capture();
		expect(await runCli(['no-such-command'], h.io)).toBe(1);
		expect(h.results()[0].error.suggestion).toContain('(serve, ');
	});
});
