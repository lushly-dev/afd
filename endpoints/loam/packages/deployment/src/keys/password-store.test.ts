import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
	MACOS_SECURITY_LINE_MAX_BYTES,
	systemPasswordStore,
	type ToolAnswer,
} from './password-store.js';

const KEY = 'AIzaCanaryKey_0123456789abcdef';
const NAME = 'loam-keys';
const WINDOWS_ROOT = resolve('TestWindows');

interface Run {
	program: string;
	args: string[];
	input: string | undefined;
	env: NodeJS.ProcessEnv | undefined;
}
/** A store whose tools answer from `answers`, one after the other, and what they were asked. */
function store(platform: NodeJS.Platform, ...answers: Partial<ToolAnswer>[]) {
	if (platform === 'win32') vi.stubEnv('SystemRoot', WINDOWS_ROOT);
	const runs: Run[] = [];
	const made = systemPasswordStore('Loam key', platform, async (program, args, input, env) => {
		runs.push({ program, args, input, env });
		return { code: 0, stdout: '', stderr: '', ...answers[runs.length - 1] };
	});
	return { runs, ...made };
}

describe('the operating system’s password store (#6509)', () => {
	afterEach(() => vi.unstubAllEnvs());

	it.each(['win32', 'darwin', 'linux'] as const)(
		'on %s, writes a key by its tool’s input alone',
		async (platform) => {
			const { runs, write } = store(platform, {}, { stdout: `${KEY}\n` });
			await write(NAME, 'gemini', KEY);
			expect(runs[0]?.input).toContain(KEY);
			for (const { args, env } of runs) {
				expect(args.join(' ')).not.toContain(KEY);
				expect(JSON.stringify(env ?? {})).not.toContain(KEY);
			}
		}
	);

	it('on Windows, reads several in one run, and an account with none is left out', async () => {
		const { runs, read } = store('win32', {
			stdout: `anthropic \r\ngemini ${KEY}\r\nother no\r\n`,
		});
		expect([...(await read(NAME, ['anthropic', 'gemini']))]).toEqual([['gemini', KEY]]);
		expect(runs).toHaveLength(1);
		expect(runs[0]?.program).toBe(
			join(WINDOWS_ROOT, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
		);
		expect(runs[0]?.env).toMatchObject({
			LOAM_KEY_DO: 'read',
			LOAM_KEY_SERVICE: NAME,
			LOAM_KEY_ACCOUNT: 'anthropic gemini',
		});
	});

	it.each([
		['darwin', [{ code: 44, stderr: 'security: not found' }]],
		// `lookup` or `clear` finds nothing, and neither does `search`.
		['linux', [{ code: 1 }, {}]],
	] as const)('on %s, takes "not found" for none, and removed', async (platform, none) => {
		const missing = store(platform, ...none, { stdout: `${KEY}\n` });
		expect([...(await missing.read(NAME, ['anthropic', 'gemini']))]).toEqual([['gemini', KEY]]);
		await expect(store(platform, ...none).remove(NAME, 'gemini')).resolves.toBeUndefined();
	});

	it('on Linux, a key it can’t get at is not one that is gone, though the tool says the same of both', async () => {
		// What `secret-tool search` lists of a locked one: no secret, and a word of why.
		const locked = {
			stdout: '[/7]\nlabel = Loam key\ncreated = 2026-12-29 12:00:00\n',
			stderr: 'secret-tool: Cannot get secret of a locked object\nattribute.account = gemini\n',
		};
		await expect(store('linux', { code: 1 }, locked).read(NAME, ['gemini'])).rejects.toThrow();
		for (const code of [0, 1])
			await expect(store('linux', { code }, locked).remove(NAME, 'gemini')).rejects.toThrow();
		// A look that was stopped, or failed without a word, found nothing out.
		for (const code of [null, 1]) {
			await expect(store('linux', { code: 1 }, { code }).read(NAME, ['gemini'])).rejects.toThrow();
			await expect(store('linux', {}, { code }).remove(NAME, 'gemini')).rejects.toThrow();
		}
		const { runs, remove } = store('linux', {}, {});
		await remove(NAME, 'gemini');
		expect(runs.map(({ args }) => args[0])).toEqual(['clear', 'search']);
	});

	it.each(['win32', 'darwin', 'linux'] as const)(
		'on %s, a tool that fails is an error, never "no key", and says nothing of what it printed',
		async (platform) => {
			const answer = { code: 2, stdout: KEY, stderr: `locked ${KEY}` };
			for (const act of [
				() => store(platform, answer).read(NAME, ['gemini']),
				() => store(platform, answer).write(NAME, 'gemini', KEY),
				() => store(platform, answer).remove(NAME, 'gemini'),
			]) {
				const error = await act().then(
					() => undefined,
					(thrown: Error) => thrown
				);
				expect(error).toBeInstanceOf(Error);
				expect(String(error?.stack)).not.toContain(KEY);
			}
		}
	);

	it('takes no name or key that a tool’s input could read as more than one word', async () => {
		for (const platform of ['win32', 'darwin', 'linux'] as const) {
			const { runs, read, write, remove } = store(platform);
			for (const name of ['', 'a b', 'a"b', '-a', 'a/b', 'a\nb']) {
				await expect(read(NAME, [name])).rejects.toThrow();
				await expect(read(name, ['gemini'])).rejects.toThrow();
				await expect(write(NAME, name, KEY)).rejects.toThrow();
				await expect(remove(name, 'gemini')).rejects.toThrow();
			}
			for (const key of ['', 'short', 'has a space', 'has"quote', 'has\\slash', `${KEY}\n`])
				await expect(write(NAME, 'gemini', key)).rejects.toThrow();
			expect(runs).toEqual([]);
			expect((await read(NAME, [])).size).toBe(0);
		}
	});

	it('on macOS, refuses a key that the tool would cut off, before it runs', async () => {
		const { runs, write } = store('darwin');
		await expect(
			write(NAME, 'gemini', 'k'.repeat(MACOS_SECURITY_LINE_MAX_BYTES))
		).rejects.toThrow();
		expect(runs).toEqual([]);
	});
});
