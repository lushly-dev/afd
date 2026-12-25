/**
 * The ten Patterns scenarios (docs/features/complete/patterns/scenarios/), run against the built
 * commands: Slice 2's exit (#3896). Each plan below writes the state its file's header describes, and
 * does between steps what the header says a person does there.
 */
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CommandResult } from '@lushly-dev/afd-core';
import {
	createInProcessExecutor,
	parseScenarioFile,
	type ScenarioResult,
} from '@lushly-dev/afd-testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Servers } from './servers.js';
import {
	EMPTY_COLLECTION,
	edit,
	LISTBOX,
	renameFieldLabel,
	writeConsumer,
	writeExample,
	writePattern,
	writeSelectLibrary,
} from './world.js';

const SCENARIOS = fileURLToPath(
	new URL('../../../docs/features/complete/patterns/scenarios/', import.meta.url)
);
/** The digest the scenario files write for the revision the pack holds. */
const CURRENT = `sha256:${'1'.repeat(64)}`;

interface World {
	directory: string;
	example: string;
	/** A second project, when the scenario has one. */
	other: string;
	servers: Servers;
	/** The result of each step so far. */
	results: CommandResult<unknown>[];
	/** Runs a command that prepares the state, which must succeed. */
	prepare: (root: string, command: string, input: object) => Promise<void>;
	/** Exports each project's pack together and serves the result. */
	serve: (...roots: string[]) => Promise<void>;
}

interface Plan {
	state: (world: World) => Promise<void>;
	/** What a person does before a step, by the step's number from 1. */
	before?: Record<number, (world: World) => Promise<void>>;
	/** The project a Specimen command runs in; `example` when absent. */
	project?: (world: World, input: Record<string, unknown>) => string;
	/** The revision the file's `CURRENT` digest stands for. */
	revision?: (world: World) => Promise<string>;
}

const copyFile = (root: string, pattern: string, name: string, extension = 'json') =>
	join(root, 'specimens', 'patterns', pattern, 'copies', `${name}.${extension}`);
const orders = { target: { role: 'region', name: 'Orders' } };

async function saveEmptyCollection({ example, prepare }: World): Promise<void> {
	await prepare(example, 'specimen-pattern-save', {
		...orders,
		id: 'orders-empty',
		pattern: 'empty-collection',
		name: 'collection-empty',
		setup: 'empty',
	});
}
/** `example` with `collection-empty` saved and packed, as Jobs 8 and 10 start. */
async function servedCopy(world: World): Promise<void> {
	await writeExample(world.example, { orders: true, compositions: true });
	await saveEmptyCollection(world);
	await world.prepare(world.example, 'specimen-pack', {});
	await world.serve(world.example);
}
const savedRevision = async ({ example }: World): Promise<string> =>
	JSON.parse(await readFile(copyFile(example, 'empty-collection', 'collection-empty'), 'utf8'))
		.revision;

const PLANS: Record<string, Plan> = {
	'01-find-by-need': {
		state: async ({ example, prepare, serve }) => {
			await writeExample(example);
			await prepare(example, 'specimen-pack', {});
			await serve(example);
		},
	},
	'02-brief-with-patterns': {
		state: async ({ example, prepare, serve }) => {
			await writeExample(example, { dropdown: true });
			await prepare(example, 'specimen-pack', {});
			await serve(example);
		},
	},
	'03-derive-an-implementation': {
		state: async ({ example, other, prepare, serve }) => {
			await writeExample(example);
			await prepare(example, 'specimen-pack', {});
			await serve(example);
			await writeSelectLibrary(other, join(example, 'pack'), 'touch', {
				tag: 'touch-select',
				className: 'TouchSelect',
				setups: ['three-options'],
			});
		},
		project: ({ other }) => other,
	},
	'04-hold-to-its-pattern': {
		state: async ({ example, prepare }) => {
			await writeExample(example, { dropdown: true });
			await prepare(example, 'specimen-pack', {});
			// Escape closes the popup and leaves focus on the page.
			await edit(
				join(example, 'dropdown.js'),
				'this.#activeIndex = -1;\n\t\t\t\t\t\tthis.focus();',
				'this.#activeIndex = -1;\n\t\t\t\t\t\tthis.shadowRoot.activeElement?.blur();'
			);
		},
	},
	'05-refuse-an-unportable-gate': {
		state: async ({ example }) => {
			await writeExample(example);
			await writePattern(example, LISTBOX);
		},
	},
	'06-save-a-working-region': {
		state: ({ example }) => writeExample(example, { orders: true }),
		before: {
			// The author fills in the pattern and binds the copy to its `empty` setup. The running server
			// must read both (STATUS.md, B4 decision 8).
			6: async ({ example }) => {
				await writePattern(example, EMPTY_COLLECTION);
				const file = copyFile(example, 'empty-collection', 'collection-empty');
				const record = JSON.parse(await readFile(file, 'utf8'));
				await writeFile(file, JSON.stringify({ ...record, setup: 'empty' }, null, '\t'));
			},
			// Umbel reads an exported pack when it starts.
			9: ({ example, servers }) => servers.deploy(join(example, '.specimen', 'export')),
			// A link in the row does what the page's click handler did.
			11: async ({ example }) => {
				const file = copyFile(example, 'collection-list', 'orders-rows', 'html');
				await edit(file, '<td>First</td>', '<td><a href="/orders/1">First</a></td>');
			},
		},
	},
	'07-see-what-went-stale': {
		state: async (world) => {
			const { example, prepare } = world;
			await writeExample(example, { orders: true, compositions: true });
			await saveEmptyCollection(world);
			await prepare(example, 'specimen-pattern-save', {
				id: 'fruit',
				target: { role: 'region', name: 'Fruit' },
				pattern: 'picker-section',
				name: 'fruit-picker',
			});
			await prepare(example, 'specimen-pack', {});
			await renameFieldLabel(example);
		},
	},
	'08-find-outdated-copies': { state: servedCopy, revision: savedRevision },
	'09-stay-out-of-context': {
		state: async ({ example, other, prepare, serve }) => {
			await writeExample(example);
			await prepare(example, 'specimen-pack', {});
			await writeSelectLibrary(other, join(example, 'pack'), 'desktop', {
				tag: 'desk-select',
				className: 'DeskSelect',
				setups: ['three-options', 'one-chosen'],
				contexts: { viewport: { minWidth: 1024 }, reason: 'Used only in the desktop console.' },
			});
			await prepare(other, 'specimen-pack', {});
			await serve(example, other);
		},
		project: ({ example, other }, input) =>
			JSON.stringify(input).includes('desk-select') ? other : example,
	},
	'10-copy-and-adapt-a-reference': {
		state: servedCopy,
		revision: savedRevision,
		before: {
			// The copy the first step served is pasted into the application, and its words changed.
			2: async ({ example, other, results }) => {
				const opened = results[0]?.data as {
					content: { pattern: { implementations: { html: string; css: string }[] } };
				};
				const [copy] = opened.content.pattern.implementations;
				if (!copy?.html.includes('No orders yet')) throw new Error('the copy was not served');
				await writeConsumer(other, join(example, 'pack'), {
					html: copy.html
						.replace('No orders yet', 'No invoices yet')
						.replace('aria-label="Orders"', 'aria-label="Invoices"'),
					css: copy.css,
				});
			},
		},
		project: ({ other }) => other,
	},
};

/** The steps that did not pass, with what was expected and what came back. */
const failures = (result: ScenarioResult) =>
	result.stepResults
		.filter((step) => step.outcome !== 'pass')
		.map((step) => ({
			step: step.stepId,
			command: step.command,
			error: step.error?.message,
			failed: step.assertions
				.filter((assertion) => !assertion.passed)
				.map(({ path, expected, actual }) => ({ path, expected, actual })),
			got: step.commandResult && JSON.stringify(step.commandResult).slice(0, 2000),
		}));

describe('the Patterns scenarios, against the built commands', () => {
	let directory: string;
	let servers: Servers;

	beforeEach(async () => {
		directory = await realpath(await mkdtemp(join(tmpdir(), 'patterns-scenarios-')));
		servers = new Servers(directory);
	});
	afterEach(async () => {
		await servers.close();
		await rm(directory, { recursive: true, force: true });
	});

	it('has a plan for every file', async () => {
		const files = (await readdir(SCENARIOS)).filter((file) => file.endsWith('.scenario.yaml'));
		expect(files.sort()).toEqual(Object.keys(PLANS).map((name) => `${name}.scenario.yaml`));
	});

	it.each(Object.entries(PLANS))('%s', async (name, plan) => {
		const parsed = await parseScenarioFile(join(SCENARIOS, `${name}.scenario.yaml`));
		if (!parsed.success) throw new Error(`${name}: ${parsed.error}`);
		const prepare: World['prepare'] = async (root, command, input) => {
			const result = await servers.specimen(root, command, input);
			if (!result.success) throw new Error(`${command}: ${JSON.stringify(result.error)}`);
		};
		const world: World = {
			directory,
			example: join(directory, 'example'),
			other: join(directory, 'other'),
			servers,
			results: [],
			prepare,
			serve: async (...roots) => {
				const exported = join(directory, 'exported');
				await mkdir(exported, { recursive: true });
				for (const root of roots)
					await prepare(root, 'specimen-pack-export', { directory: exported });
				await servers.deploy(exported);
			},
		};
		await plan.state(world);
		const revision = (await plan.revision?.(world)) ?? CURRENT;
		// Put in the file, never in an answer, so a wrong revision from a command still fails.
		const scenario: typeof parsed.scenario = JSON.parse(
			JSON.stringify(parsed.scenario).replaceAll(CURRENT, revision)
		);

		const executor = createInProcessExecutor({
			stopOnFailure: false,
			handler: async (command, given) => {
				await plan.before?.[world.results.length + 1]?.(world);
				const input = given ?? {};
				const result = command.startsWith('components-')
					? await servers.umbel(command, input)
					: await servers.specimen(plan.project?.(world, input) ?? world.example, command, input);
				world.results.push(result);
				return result;
			},
		});
		const result = await executor.execute(scenario);
		expect(failures(result)).toEqual([]);
		expect(result.passedSteps).toBe(scenario.steps.length);
	});
});
