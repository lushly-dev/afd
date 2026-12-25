import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createCli } from '../cli.js';

const EDITED = 'name: My scenario\ndescription: Hours of work\njob: mine\nsteps: []\n';

describe('afd scenario init', () => {
	let directory: string;

	const init = (file: string) =>
		createCli().exitOverride().parseAsync(['scenario', 'init', '--output', file], { from: 'user' });

	beforeEach(async () => {
		directory = await mkdtemp(join(tmpdir(), 'afd-scenario-init-'));
		vi.spyOn(console, 'log').mockImplementation(() => undefined);
		vi.spyOn(console, 'error').mockImplementation(() => undefined);
		vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await rm(directory, { recursive: true, force: true });
	});

	it('creates the sample where there is no file', async () => {
		const file = join(directory, 'new.scenario.yaml');

		await init(file);

		expect(await readFile(file, 'utf8')).toContain('create-and-complete-todo');
	});

	it('keeps a file that is already there', async () => {
		const file = join(directory, 'mine.scenario.yaml');
		await writeFile(file, EDITED);

		await init(file);

		expect(await readFile(file, 'utf8')).toBe(EDITED);
	});

	it('says the file exists, suggests another --output and exits 1', async () => {
		const file = join(directory, 'mine.scenario.yaml');
		await writeFile(file, EDITED);

		await init(file);

		const printed = vi.mocked(console.error).mock.calls.flat().join('\n');
		expect(printed).toContain('already exists');
		expect(printed).toContain('--output');
		expect(process.exit).toHaveBeenCalledExactlyOnceWith(1);
	});
});
