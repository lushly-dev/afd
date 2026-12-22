/** The `specimen-brief` scenarios (`scenarios/brief/`), run against the command in a project each. */
import { cp, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInProcessExecutor, parseScenarioFile } from '@lushly-dev/afd-testing';
import { executeSpecimenBrief } from '@lushly-dev/specimen-afd';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const SCENARIOS = fileURLToPath(new URL('../scenarios/brief/', import.meta.url));
const PACK = fileURLToPath(
	new URL('../../../foundations/specimen/fixtures/pack/exported/', import.meta.url)
);

let root: string;
beforeEach(async () => {
	root = await realpath(await mkdtemp(join(tmpdir(), 'specimen-brief-scenarios-')));
	await mkdir(join(root, '.git'));
});
afterEach(() => rm(root, { recursive: true, force: true }));

/** A page in a project that installs the example library, which ships its pack. */
async function installed(): Promise<void> {
	const library = join(root, 'node_modules', 'example-components');
	await cp(PACK, join(library, 'pack'), { recursive: true });
	await writeFile(
		join(library, 'package.json'),
		'{"name":"example-components","version":"1.0.0","exports":{"./pack/*":"./pack/*"}}'
	);
	await writeFile(join(root, 'package.json'), '{"dependencies":{"example-components":"^1.0.0"}}');
	await mkdir(join(root, 'src'));
	await writeFile(
		join(root, 'src', 'page.html'),
		'<example-field label="Email"></example-field>\n<example-select label="Size"><example-optoin>S</example-optoin></example-select>\n'
	);
}

/** A project with no pack among its dependencies, and one in a directory of its own. */
async function without(): Promise<void> {
	await writeFile(join(root, 'package.json'), '{"dependencies":{}}');
	await cp(PACK, join(root, 'vendor', 'example-pack'), { recursive: true });
}

describe('specimen-brief scenarios', () => {
	it.each([
		['01-brief-before-writing', installed],
		['02-brief-from-a-file', installed],
		['03-unknown-tag', installed],
		['04-no-guidance-written', installed],
		['05-no-pack', without],
	])('%s', async (name, prepare) => {
		await prepare();
		const parsed = await parseScenarioFile(join(SCENARIOS, `${name}.scenario.yaml`));
		if (!parsed.success) throw new Error(parsed.error);
		const run = await createInProcessExecutor({
			handler: (command, input) => {
				expect(command).toBe('specimen-brief');
				return executeSpecimenBrief(input, { root });
			},
		}).execute(parsed.scenario);
		const failures = run.stepResults
			.filter((step) => step.outcome !== 'pass')
			.map((step) => ({ step: step.stepId, error: step.error?.message, got: step.commandResult }));
		expect(failures).toEqual([]);
		expect(run.outcome).toBe('pass');
	});
});
