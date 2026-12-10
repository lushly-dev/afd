import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
	flattenAnthropicModelMeta,
	flattenOpenAiModelMeta,
	narrowBoundActivities,
	narrowFastJsonPatch,
	stubApprovalSchema,
	stubInterruptResume,
	stubInterruptSerialization,
} from '../scripts/narrow-runtime.mjs';

const require = createRequire(import.meta.url);
const copilotPkg = require.resolve('../package.json');
const nodeModules = join(dirname(copilotPkg), 'node_modules');

describe('narrowing @lushly-dev/loam-copilot worker runtime frames', () => {
	it('flattens @tanstack/ai-openai model-meta while preserving every exported value and helper', async () => {
		const metaPath = join(nodeModules, '@tanstack/ai-openai/dist/esm/model-meta.js');
		const original = await import(pathToFileURL(metaPath).href);
		const flattened = await flattenOpenAiModelMeta(metaPath);
		expect(flattened.length).toBeLessThan(12_000);
		expect(flattened).not.toContain('GPT5_2 =');
		const mod = await import(`data:text/javascript,${encodeURIComponent(flattened)}`);
		expect(mod.OPENAI_MODEL_INPUT_MODALITIES).toEqual(original.OPENAI_MODEL_INPUT_MODALITIES);
		expect(mod.OPENAI_MODEL_REASONING).toEqual(original.OPENAI_MODEL_REASONING);
		expect(mod.OPENAI_MODEL_MID_CONVERSATION_CHANNELS).toEqual(
			original.OPENAI_MODEL_MID_CONVERSATION_CHANNELS
		);
		expect(mod.openAIModelRejectsSamplingParams('gpt-5')).toBe(
			original.openAIModelRejectsSamplingParams('gpt-5')
		);
		expect(mod.openAIModelUsesExplicitPromptCache('gpt-5.6')).toBe(
			original.openAIModelUsesExplicitPromptCache('gpt-5.6')
		);
	});

	it('flattens @tanstack/ai-anthropic model-meta while preserving every exported value and helper', async () => {
		const metaPath = join(nodeModules, '@tanstack/ai-anthropic/dist/esm/model-meta.js');
		const original = await import(pathToFileURL(metaPath).href);
		const flattened = await flattenAnthropicModelMeta(metaPath);
		expect(flattened.length).toBeLessThan(8_000);
		const mod = await import(`data:text/javascript,${encodeURIComponent(flattened)}`);
		expect(mod.ANTHROPIC_MODEL_INPUT_MODALITIES).toEqual(original.ANTHROPIC_MODEL_INPUT_MODALITIES);
		expect(mod.ANTHROPIC_MODEL_REASONING).toEqual(original.ANTHROPIC_MODEL_REASONING);
		expect([...mod.ANTHROPIC_COMBINED_TOOLS_AND_SCHEMA_MODELS]).toEqual([
			...original.ANTHROPIC_COMBINED_TOOLS_AND_SCHEMA_MODELS,
		]);
		for (const model of original.ANTHROPIC_MODELS as string[]) {
			expect(mod.getAnthropicDefaultMaxTokens(model, { stream: true })).toBe(
				original.getAnthropicDefaultMaxTokens(model, { stream: true })
			);
			expect(mod.getAnthropicDefaultMaxTokens(model, { stream: false })).toBe(
				original.getAnthropicDefaultMaxTokens(model, { stream: false })
			);
		}
	});

	it('replaces non-chat bound activity imports with fail-closed stubs', async () => {
		const boundPath = join(nodeModules, '@tanstack/ai/dist/esm/activities/chat/agents/bound.js');
		const source = await readFile(boundPath, 'utf8');
		const narrowed = narrowBoundActivities(source);
		expect(narrowed).toContain('import { chat } from "../index.js";');
		expect(narrowed).not.toContain('generateVideo/index.js');
		expect(narrowed).not.toContain('summarize/index.js');
		expect(() => narrowBoundActivities('export const x = 1;')).toThrow(/agents\/bound\.js changed/);
	});

	it('stubs interrupt, approval-schema, and fast-json-patch modules cleanly and fails on shape drift', async () => {
		const ir = await readFile(
			join(nodeModules, '@tanstack/ai/dist/esm/interrupt-resume.js'),
			'utf8'
		);
		expect(stubInterruptResume(ir)).toContain('INTERRUPT_BINDING_METADATA_KEY');
		expect(() => stubInterruptResume('export {}')).toThrow(/interrupt-resume\.js changed/);

		const is = await readFile(
			join(nodeModules, '@tanstack/ai/dist/esm/interrupt-serialization.js'),
			'utf8'
		);
		expect(stubInterruptSerialization(is)).toContain('canonicalInterruptJson');
		expect(() => stubInterruptSerialization('export {}')).toThrow(
			/interrupt-serialization\.js changed/
		);

		const as = await readFile(
			join(nodeModules, '@tanstack/ai/dist/esm/activities/chat/tools/approval-schema.js'),
			'utf8'
		);
		expect(stubApprovalSchema(as)).toContain('normalizeApprovalSchema');
		expect(() => stubApprovalSchema('export {}')).toThrow(/approval-schema\.js changed/);

		const aiRequire = createRequire(join(nodeModules, '@tanstack/ai/package.json'));
		const jp = await readFile(
			join(dirname(aiRequire.resolve('fast-json-patch/package.json')), 'index.mjs'),
			'utf8'
		);
		expect(narrowFastJsonPatch(jp)).toContain('./module/core.mjs');
		expect(() => narrowFastJsonPatch('export {}')).toThrow(/fast-json-patch index\.mjs changed/);
	});

	it('fails closed when upstream OpenAI model-meta source changes', async () => {
		const dir = await mkdtemp(join(tmpdir(), 'loam-narrow-runtime-'));
		try {
			const oaOrig = await readFile(
				join(nodeModules, '@tanstack/ai-openai/dist/esm/model-meta.js'),
				'utf8'
			);
			const oaModified = join(dir, 'openai-meta.mjs');
			await writeFile(
				oaModified,
				`${oaOrig}\nconst PRIVATE_FLAG = true;\nexport function openAIExtra() { return PRIVATE_FLAG; }\n`
			);
			await expect(flattenOpenAiModelMeta(oaModified)).rejects.toThrow(
				/ai-openai model-meta\.js changed/
			);
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});
});
