import { describe, expect, it } from 'vitest';
import { runCli } from './cli.js';

/** Runs the CLI against a bench that only notes what it was asked to do. */
async function call(args: string[]) {
	const asked: string[] = [];
	let text = '';
	const bench = new Proxy(
		{},
		{
			get(_target, name) {
				if (name === 'then') return undefined;
				if (name === 'close') return async () => {};
				return async (...input: unknown[]) => {
					asked.push(`${String(name)} ${JSON.stringify(input)}`);
					throw new Error('stop here');
				};
			},
		}
	);
	const code = await runCli(args, {
		stdout: (value) => {
			text += value;
		},
		stderr: () => {},
		createBench: async () => bench as never,
	});
	return { asked, code, result: JSON.parse(text) };
}

describe('an empty specimen id', () => {
	it('control: a named id reaches the bench as one specimen', async () => {
		const { asked } = await call(['run', 'button-primary']);
		expect(asked.join()).toContain('button-primary');
	});

	it.each([
		['run', 'the empty id started a run of every specimen'],
		['baseline', 'the empty id started a new baseline for every specimen'],
	])('is refused by %s instead of selecting everything', async (action, message) => {
		const { asked } = await call([action, '']);
		expect(asked, message).toEqual([]);
	});

	it.each([
		['a11y', ''],
		['profile', ''],
		['themes', ''],
		['coverage', ''],
		['contract', ''],
		['pack', ''],
		['capture', 'button-primary', ''],
		['', 'baseline'],
	])('is named in the refusal of "%s" "%s"', async (...args) => {
		const { asked, code, result } = await call(args);
		expect(asked).toEqual([]);
		expect(code).toBe(1);
		expect(result.error).toMatchObject({
			code: 'SPECIMEN_CLI_ERROR',
			message: expect.stringMatching(/^An argument to \S+ is empty; it needs a value$/),
			suggestion: expect.any(String),
		});
	});
});
