/**
 * @fileoverview P7-C3's `gradeAffordance` half (phase 7 specification, 13.3; D233): a deployment app shown the copilot's
 * form (phase 5's 4.5) and an artifact 3.7's, graded through the copilot's own runtime on phase 5's test provider, with
 * scripted answers; each prompt one request and no picked command run.
 */

import { createTestProvider, type TestProviderV1 } from '@lushly-dev/loam-copilot/test-provider';
import { describe, expect, it } from 'vitest';
import { type AffordanceModelV1, gradeAffordance } from './index.js';

const MANIFEST = {
	manifest_version: 5,
	plugin: { id: 'pantry', title: 'Pantry', version: '0.1.0', kind: 'native', domains: ['pantry'] },
	commands: [
		{
			name: 'pantry-item-add',
			title: 'Add an item',
			description: 'Add an item to the pantry by name.',
			input_schema: {
				type: 'object',
				properties: { name: { type: 'string', description: 'The item, as the person says it' } },
				required: ['name'],
			},
		},
		{
			name: 'pantry-item-list',
			title: 'List the items',
			description: 'Read what is in the pantry.',
			input_schema: { type: 'object', properties: {} },
		},
	],
};

const PROMPTS = {
	prompts: [
		{ prompt: 'Put rice in the pantry', expect: 'pantry-item-add', input: { name: 'rice' } },
		{ prompt: 'What is in the pantry?', expect: 'pantry-item-list' },
		{ prompt: 'Add flour', expect: 'pantry-item-add', input: { name: 'flour' } },
	],
};

/** The test provider answering grading requests with `rounds`, one each, and the model it stands for. */
function scripted(rounds: Parameters<typeof createTestProvider>[0]['scripts'][string]): {
	model: AffordanceModelV1;
	provider: TestProviderV1;
} {
	const provider = createTestProvider({ scripts: { grade: rounds }, grade: 'grade', delayMs: 0 });
	return {
		provider,
		model: { provider: { id: 'test', kind: 'test', model: 'scripted' }, send: provider.send },
	};
}

const gradingBodies = (provider: TestProviderV1) =>
	provider.bodies.filter((body) =>
		JSON.stringify(body.system ?? '').includes('Loam affordance grading')
	);

describe('P7-C3: gradeAffordance', () => {
	it('P7-C3: shows a deployment app the copilot’s form and grades each prompt with one request', async () => {
		const { model, provider } = scripted([
			{ tools: [{ name: 'pantry-item-add', input: { name: 'rice' } }] },
			{ tools: [{ name: 'pantry-item-list', input: {} }] },
			// Right command, wrong input: a miss that names the command picked.
			{ tools: [{ name: 'pantry-item-add', input: { name: 'sugar' } }] },
		]);
		const graded = await gradeAffordance({ manifest: MANIFEST, prompts: PROMPTS, model });
		expect(graded).toMatchObject({
			ok: true,
			affordance: {
				prompts: 3,
				correct: 2,
				threshold: 0.75,
				model: 'scripted',
				misses: [{ prompt: 2, expected: 'pantry-item-add', picked: 'pantry-item-add' }],
			},
		});
		expect(graded.ok && graded.affordance.grade).toBeCloseTo(2 / 3);
		const bodies = gradingBodies(provider);
		expect(bodies).toHaveLength(3);
		// The copilot's form: the command's own description and its whole schema, the property's description included.
		const tools = JSON.stringify(bodies[0]?.tools);
		expect(tools).toContain('Add an item to the pantry by name.');
		expect(tools).toContain('The item, as the person says it');
		// One user message, the prompt, and no tool result: nothing ran.
		expect(bodies[0]?.messages).toEqual([{ role: 'user', content: 'Put rice in the pantry' }]);
		for (const body of bodies) expect(JSON.stringify(body.messages)).not.toContain('tool_result');
	});

	it('P7-C3: shows an artifact 3.7’s form: its names, the shell’s line and structural schemas alone', async () => {
		const { model, provider } = scripted([
			{ tools: [{ name: 'pantry-item-add', input: { name: 'rice' } }] },
			{ text: 'Nothing to call.' },
			{ tools: [{ name: 'pantry-item-remove', input: {} }] },
		]);
		const graded = await gradeAffordance({
			manifest: MANIFEST,
			prompts: PROMPTS,
			model,
			form: 'artifact',
		});
		expect(graded).toMatchObject({
			ok: true,
			affordance: {
				correct: 1,
				// A text answer, and a name the app does not declare, are each a miss with nothing picked.
				misses: [
					{ prompt: 1, expected: 'pantry-item-list', picked: null },
					{ prompt: 2, expected: 'pantry-item-add', picked: null },
				],
			},
		});
		const tools = JSON.stringify(gradingBodies(provider)[0]?.tools);
		expect(tools).toContain('A command of pantry, an app built in this workspace');
		expect(tools).not.toContain('Add an item to the pantry by name.');
		expect(tools).not.toContain('The item, as the person says it');
	});

	it('P7-C3: answers a prompt file’s refusals, and rejects when the provider fails', async () => {
		const { model } = scripted([{ text: 'unused' }]);
		const refused = await gradeAffordance({
			manifest: MANIFEST,
			prompts: { prompts: [{ prompt: 'Add rice', expect: 'pantry-item-take' }] },
			model,
		});
		expect(refused).toMatchObject({
			ok: false,
			refusals: [{ code: 'APP_AFFORDANCE_INVALID', key: 'prompts[0].expect' }],
		});
		const failing: AffordanceModelV1 = {
			provider: { id: 'test', kind: 'test', model: 'scripted' },
			async send() {
				throw Object.assign(new Error('down'), { code: 'MODEL_UNREACHABLE' });
			},
		};
		await expect(
			gradeAffordance({ manifest: MANIFEST, prompts: PROMPTS, model: failing })
		).rejects.toMatchObject({ code: 'MODEL_UNREACHABLE' });
	});

	it('P7-C3: reads a pick’s input as the model sent it, before the schema, so a key the prompt does not name may be missing', async () => {
		const manifest = {
			...MANIFEST,
			commands: [
				{
					name: 'pantry-item-move',
					description: 'Move an item to a shelf.',
					input_schema: {
						type: 'object',
						properties: { name: { type: 'string' }, shelf: { type: 'string' } },
						required: ['name', 'shelf'],
					},
				},
			],
		};
		const { model } = scripted([
			{ tools: [{ name: 'pantry-item-move', input: { name: 'rice' } }] },
		]);
		const graded = await gradeAffordance({
			manifest,
			prompts: {
				prompts: [{ prompt: 'Move the rice', expect: 'pantry-item-move', input: { name: 'rice' } }],
			},
			model,
		});
		expect(graded).toMatchObject({ ok: true, affordance: { correct: 1, misses: [] } });
	});

	it('P7-C3: shows no command hidden from the agent: a prompt cannot expect one, and a pick of one is a miss', async () => {
		const manifest = {
			...MANIFEST,
			commands: [
				...MANIFEST.commands,
				{
					name: 'pantry-item-purge',
					description: 'Empty the pantry.',
					input_schema: { type: 'object', properties: {} },
					expose: { agent: false },
				},
			],
		};
		const { model, provider } = scripted([{ tools: [{ name: 'pantry-item-purge', input: {} }] }]);
		const refused = await gradeAffordance({
			manifest,
			prompts: { prompts: [{ prompt: 'Empty the pantry', expect: 'pantry-item-purge' }] },
			model,
		});
		expect(refused).toMatchObject({
			ok: false,
			refusals: [{ code: 'APP_AFFORDANCE_INVALID', details: { rule: 'expect', prompt: 0 } }],
		});
		const graded = await gradeAffordance({
			manifest,
			prompts: { prompts: [{ prompt: 'What is in the pantry?', expect: 'pantry-item-list' }] },
			model,
		});
		expect(graded).toMatchObject({
			ok: true,
			affordance: {
				correct: 0,
				misses: [{ prompt: 0, expected: 'pantry-item-list', picked: null }],
			},
		});
		expect(JSON.stringify(gradingBodies(provider)[0]?.tools)).not.toContain('pantry-item-purge');
	});
});
