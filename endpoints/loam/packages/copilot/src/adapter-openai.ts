/**
 * The two OpenAI adapters over the model port (4.3): the Responses API for `openai`, whose reasoning models refuse
 * function tools on Chat Completions (#5447), and Chat Completions for `openai-compatible`, which is what a compatible
 * server speaks. `dangerouslyAllowBrowser` only lets the client run in a worker, which holds no key.
 */
import { createOpenaiChatCompletions, OpenAITextAdapter } from '@tanstack/ai-openai';
import type { AdapterFactory } from './tanstack.js';

/** The one `include` the relays forward (4.2). */
const ENCRYPTED_REASONING = 'reasoning.encrypted_content';

/**
 * The models TanStack AI 1.4's table gives no reasoning, beside the older `gpt-3*`, `gpt-4*` and `chatgpt-*` families,
 * which the pattern below covers.
 */
const NOT_REASONING = new Set([
	'gpt-6.1-terra',
	'gpt-6.1-terra-pro',
	'o3-deep-research',
	'o4-mini-deep-research',
	'gpt-audio',
	'gpt-audio-mini',
	'gpt-5-chat-latest',
	'gpt-5.1-chat-latest',
]);

/**
 * Whether OpenAI's `model` reasons, so its reasoning can be asked for encrypted: OpenAI refuses that of a model that
 * does not. It follows TanStack's model table, and a model the table does not know counts as one that reasons, since
 * the models that do not are the older ones. A fine-tuned model is named `ft:<base>:…`.
 */
export function openaiModelReasons(model: string): boolean {
	const base = model.replace(/^ft:/, '').split(':')[0] ?? '';
	return !/^(?:gpt-[34]|chatgpt-)/.test(base) && !NOT_REASONING.has(base);
}

/**
 * TanStack's Responses adapter, asking for the reasoning encrypted. The relays send `store: false`, so OpenAI keeps
 * nothing between a turn's rounds, and a tool's result must go back beside the reasoning that called the tool.
 */
class ResponsesAdapter extends OpenAITextAdapter<never> {
	protected override mapOptionsToRequest(options: never): never {
		const { include: _include, ...request } = super.mapOptionsToRequest(options) as Record<
			string,
			unknown
		>;
		return {
			...request,
			...(openaiModelReasons(String(request.model)) ? { include: [ENCRYPTED_REASONING] } : {}),
		} as never;
	}
}

export const openaiAdapter: AdapterFactory = (provider, fetchImpl) => {
	const config = { fetch: fetchImpl, maxRetries: 0, dangerouslyAllowBrowser: true };
	if (provider.kind === 'openai')
		return new ResponsesAdapter(
			{ apiKey: 'loam-model-port', ...config } as never,
			provider.model as never
		) as never;
	return createOpenaiChatCompletions(
		provider.model as never,
		'loam-model-port',
		config as never
	) as never;
};
