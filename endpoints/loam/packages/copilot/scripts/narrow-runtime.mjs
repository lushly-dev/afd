/**
 * narrowCopilotRuntime: a Vite plugin for `@lushly-dev/loam-copilot`'s sandboxed `blob:` worker
 * frames (`runtime-anthropic.js`, `runtime-openai.js`):
 *
 * - Flattens `@tanstack/ai-openai/dist/esm/model-meta.js` and
 *   `@tanstack/ai-anthropic/dist/esm/model-meta.js` by evaluating their pure static exports at build
 *   time and emitting only the exported tables + lookup functions. This drops ~54 KB of unexported
 *   model-descriptor fields (`pricing`, `description`, `contextWindow`) that Rolldown otherwise keeps
 *   alive because the exported modality/reasoning maps index into those descriptors, while preserving
 *   100% identical runtime values for every export.
 * - Replaces TanStack AI's `interrupt-resume.js`, `interrupt-serialization.js`, and
 *   `tools/approval-schema.js` with fail-closed stubs: Loam's copilot worker (`src/tanstack.ts`)
 *   registers no `needsApproval`, no client tools, and no interrupts (phase 5, 4.3).
 * - Narrows `fast-json-patch` to `applyPatch` from `fast-json-patch/module/core.mjs`, dropping
 *   unused `duplex.mjs` (`observe`/`compare`/`generate`).
 */
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

// Reviewed SHA-256 digests of the flattened TanStack model-meta modules (LF-normalized).
// Rejecting unreviewed source changes prevents a dependency update that adds private module
// bindings or alters lookup logic from silently emitting broken `toString()` functions.
const REVIEWED_OPENAI_MODEL_META_SHA256 =
	'297735481f7531e8a28ebf6b96ddca5208bedb1bdc9cc4d94e4d2e4ddf114673';
const REVIEWED_ANTHROPIC_MODEL_META_SHA256 =
	'd96ccbef25a1c1e8f72580f53fc31da15f3f915d8a6adaa176acc1563e78c74f';

const OPENAI_MODEL_META =
	/[\\/]@tanstack[\\/]ai-openai[\\/]dist[\\/]esm[\\/]model-meta\.js(\?.*)?$/;
const ANTHROPIC_MODEL_META =
	/[\\/]@tanstack[\\/]ai-anthropic[\\/]dist[\\/]esm[\\/]model-meta\.js(\?.*)?$/;
const INTERRUPT_RESUME = /[\\/]@tanstack[\\/]ai[\\/]dist[\\/]esm[\\/]interrupt-resume\.js(\?.*)?$/;
const INTERRUPT_SERIALIZATION =
	/[\\/]@tanstack[\\/]ai[\\/]dist[\\/]esm[\\/]interrupt-serialization\.js(\?.*)?$/;
const APPROVAL_SCHEMA =
	/[\\/]@tanstack[\\/]ai[\\/]dist[\\/]esm[\\/]activities[\\/]chat[\\/]tools[\\/]approval-schema\.js(\?.*)?$/;
const FAST_JSON_PATCH = /[\\/]fast-json-patch[\\/]index\.mjs(\?.*)?$/;
const BOUND_ACTIVITIES =
	/[\\/]@tanstack[\\/]ai[\\/]dist[\\/]esm[\\/]activities[\\/]chat[\\/]agents[\\/]bound\.js(\?.*)?$/;

const UNUSED_BOUND_IMPORTS = [
	['summarize', '../../summarize/index.js'],
	['generateImage', '../../generateImage/index.js'],
	['generateVideo', '../../generateVideo/index.js'],
	['generateAudio', '../../generateAudio/index.js'],
	['generateSpeech', '../../generateSpeech/index.js'],
	['generateVoice', '../../generateVoice/index.js'],
	['generateTranscription', '../../generateTranscription/index.js'],
	['generateWorld', '../../generateWorld/index.js'],
	['generateLiveVideo', '../../generateLiveVideo/index.js'],
	['embed', '../../embed/index.js'],
	['rerank', '../../rerank/index.js'],
	['decide', '../../evaluate/index.js'],
];

function serializeExport(name, value) {
	if (value instanceof Set) {
		return `export const ${name} = /* @__PURE__ */ new Set(${JSON.stringify([...value])});`;
	}
	return `export const ${name} = ${JSON.stringify(value)};`;
}

export async function flattenOpenAiModelMeta(filePath) {
	const raw = await readFile(filePath, 'utf8');
	const digest = createHash('sha256').update(raw.replace(/\r\n/g, '\n')).digest('hex');
	if (digest !== REVIEWED_OPENAI_MODEL_META_SHA256) {
		throw new Error(
			`narrow-runtime: @tanstack/ai-openai model-meta.js changed (sha256 ${digest}); review scripts/narrow-runtime.mjs`
		);
	}
	const mod = await import(pathToFileURL(filePath).href);
	if (
		typeof mod.openAIModelRejectsSamplingParams !== 'function' ||
		typeof mod.openAIModelUsesExplicitPromptCache !== 'function' ||
		typeof mod.OPENAI_MODEL_REASONING !== 'object'
	) {
		throw new Error(
			'narrow-runtime: @tanstack/ai-openai model-meta.js changed shape; review scripts/narrow-runtime.mjs'
		);
	}
	const lines = [];
	for (const [key, value] of Object.entries(mod)) {
		if (typeof value === 'function') {
			lines.push(`export ${value.toString()}`);
		} else {
			lines.push(serializeExport(key, value));
		}
	}
	return `${lines.join('\n')}\n`;
}

export async function flattenAnthropicModelMeta(filePath) {
	const raw = await readFile(filePath, 'utf8');
	const digest = createHash('sha256').update(raw.replace(/\r\n/g, '\n')).digest('hex');
	if (digest !== REVIEWED_ANTHROPIC_MODEL_META_SHA256) {
		throw new Error(
			`narrow-runtime: @tanstack/ai-anthropic model-meta.js changed (sha256 ${digest}); review scripts/narrow-runtime.mjs`
		);
	}
	const mod = await import(pathToFileURL(filePath).href);
	if (
		typeof mod.getAnthropicDefaultMaxTokens !== 'function' ||
		!Array.isArray(mod.ANTHROPIC_MODELS) ||
		!mod.getAnthropicDefaultMaxTokens.toString().includes('ANTHROPIC_MODEL_MAX_OUTPUT_TOKENS')
	) {
		throw new Error(
			'narrow-runtime: @tanstack/ai-anthropic model-meta.js changed shape; review scripts/narrow-runtime.mjs'
		);
	}
	const fallbackDefault = mod.getAnthropicDefaultMaxTokens('__loam_unknown__', { stream: true });
	const maxTokens = {};
	for (const model of mod.ANTHROPIC_MODELS) {
		const ceiling = mod.getAnthropicDefaultMaxTokens(model, { stream: true });
		if (ceiling !== fallbackDefault) maxTokens[model] = ceiling;
	}
	const lines = [`const ANTHROPIC_MODEL_MAX_OUTPUT_TOKENS = ${JSON.stringify(maxTokens)};`];
	for (const [key, value] of Object.entries(mod)) {
		if (typeof value === 'function') {
			lines.push(`export ${value.toString()}`);
		} else {
			lines.push(serializeExport(key, value));
		}
	}
	return `${lines.join('\n')}\n`;
}

export function stubInterruptResume(source) {
	const keyMatch = source.match(/INTERRUPT_BINDING_METADATA_KEY\s*=\s*("[^"]+")/);
	if (!keyMatch || !source.includes('validateInterruptResumeBatch')) {
		throw new Error(
			'narrow-runtime: @tanstack/ai interrupt-resume.js changed shape; review scripts/narrow-runtime.mjs'
		);
	}
	return [
		`export const INTERRUPT_BINDING_METADATA_KEY = ${keyMatch[1]};`,
		'export class InterruptResumeValidationError extends Error { constructor(errors) { super("narrow-runtime: interrupts are disabled in Loam copilot worker"); this.name = "InterruptResumeValidationError"; this.errors = errors; } }',
		'export function readInterruptBinding() { return undefined; }',
		'export function readUnopenedInterruptBinding() { return undefined; }',
		'export function interruptItemError() { throw new Error("narrow-runtime: interrupts are disabled in Loam copilot worker"); }',
		'export function validateInterruptResumeBatch() { throw new Error("narrow-runtime: interrupts are disabled in Loam copilot worker"); }',
		'export function withInterruptBinding() { throw new Error("narrow-runtime: interrupts are disabled in Loam copilot worker"); }',
		'export function withoutInterruptBinding() { throw new Error("narrow-runtime: interrupts are disabled in Loam copilot worker"); }',
		'',
	].join('\n');
}

export function stubInterruptSerialization(source) {
	if (!source.includes('canonicalInterruptJson') || !source.includes('digestInterruptJson')) {
		throw new Error(
			'narrow-runtime: @tanstack/ai interrupt-serialization.js changed shape; review scripts/narrow-runtime.mjs'
		);
	}
	return [
		'export function canonicalInterruptJson() { throw new Error("narrow-runtime: interrupts are disabled in Loam copilot worker"); }',
		'export function digestInterruptJson() { throw new Error("narrow-runtime: interrupts are disabled in Loam copilot worker"); }',
		'export function cloneAndDeepFreezeJson() { throw new Error("narrow-runtime: interrupts are disabled in Loam copilot worker"); }',
		'',
	].join('\n');
}

export function stubApprovalSchema(source) {
	if (!source.includes('normalizeApprovalSchema') || !source.includes('hashSchemaInput')) {
		throw new Error(
			'narrow-runtime: @tanstack/ai approval-schema.js changed shape; review scripts/narrow-runtime.mjs'
		);
	}
	return [
		'export function normalizeApprovalSchema() { throw new Error("narrow-runtime: tool approvals are disabled in Loam copilot worker"); }',
		'export function hashSchemaInput() { throw new Error("narrow-runtime: tool approvals are disabled in Loam copilot worker"); }',
		'',
	].join('\n');
}

export function narrowFastJsonPatch(source) {
	if (!source.includes('./module/core.mjs')) {
		throw new Error(
			'narrow-runtime: fast-json-patch index.mjs changed shape; review scripts/narrow-runtime.mjs'
		);
	}
	return 'import { applyPatch } from "./module/core.mjs";\nexport { applyPatch };\nexport default { applyPatch };\n';
}

export function narrowBoundActivities(source) {
	let next = source;
	let replaced = 0;
	for (const [name, spec] of UNUSED_BOUND_IMPORTS) {
		const line = `import { ${name} } from "${spec}";`;
		if (!next.includes(line)) continue;
		next = next.replace(
			line,
			`const ${name} = () => { throw new Error("narrow-runtime: ${name} activity is disabled in Loam copilot worker"); };`
		);
		replaced += 1;
	}
	if (replaced !== UNUSED_BOUND_IMPORTS.length) {
		throw new Error(
			`narrow-runtime: @tanstack/ai agents/bound.js changed (matched ${replaced}/${UNUSED_BOUND_IMPORTS.length} non-chat activity imports); review scripts/narrow-runtime.mjs`
		);
	}
	return next;
}

export function narrowCopilotRuntime() {
	return {
		name: 'loam-narrow-copilot-runtime',
		enforce: 'pre',
		async transform(code, id) {
			const cleanId = id.replace(/\?.*$/, '');
			if (OPENAI_MODEL_META.test(cleanId)) {
				return { code: await flattenOpenAiModelMeta(cleanId), map: null, moduleSideEffects: false };
			}
			if (ANTHROPIC_MODEL_META.test(cleanId)) {
				return {
					code: await flattenAnthropicModelMeta(cleanId),
					map: null,
					moduleSideEffects: false,
				};
			}
			if (INTERRUPT_RESUME.test(cleanId)) {
				return { code: stubInterruptResume(code), map: null, moduleSideEffects: false };
			}
			if (INTERRUPT_SERIALIZATION.test(cleanId)) {
				return { code: stubInterruptSerialization(code), map: null, moduleSideEffects: false };
			}
			if (APPROVAL_SCHEMA.test(cleanId)) {
				return { code: stubApprovalSchema(code), map: null, moduleSideEffects: false };
			}
			if (FAST_JSON_PATCH.test(cleanId)) {
				return { code: narrowFastJsonPatch(code), map: null, moduleSideEffects: false };
			}
			if (BOUND_ACTIVITIES.test(cleanId)) {
				return { code: narrowBoundActivities(code), map: null, moduleSideEffects: false };
			}
			return null;
		},
	};
}
