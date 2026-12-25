import type { GenerateContentResponse } from '@google/genai';
import { describe, expect, it } from 'vitest';
import { GeminiModel } from './gemini.js';

/** A Gemini API error as `@google/genai` reports it: the status in a JSON message. */
function apiError(code: number, status: string, message: string): Error {
	return new Error(JSON.stringify({ error: { code, message, status } }));
}

/** Ask once; Gemini fails the first request with `error` and answers the second. */
async function ask(error: Error): Promise<string | undefined> {
	const answers: Array<Error | GenerateContentResponse> = [
		error,
		{
			candidates: [{ content: { parts: [{ text: 'Two todos.' }] } }],
		} as GenerateContentResponse,
	];
	const model = new GeminiModel({
		apiKey: 'test',
		retryDelayMs: 0,
		async generateContent() {
			const answer = answers.shift();
			if (answer instanceof Error) throw answer;
			return answer as GenerateContentResponse;
		},
	});
	const reply = await model.respond({ system: '', messages: [], tools: [] });
	return reply.text;
}

describe('a Gemini request that fails once', () => {
	it('is retried after 503 UNAVAILABLE', async () => {
		await expect(ask(apiError(503, 'UNAVAILABLE', 'The model is overloaded.'))).resolves.toBe(
			'Two todos.'
		);
	});

	it('is retried after 504 DEADLINE_EXCEEDED', async () => {
		const error = apiError(504, 'DEADLINE_EXCEEDED', 'Deadline expired.');
		const answer = await ask(error).catch((ended: Error) => ended.message);
		expect(answer, 'a 504 ended the turn').toBe('Two todos.');
	});
});
