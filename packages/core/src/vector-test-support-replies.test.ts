/**
 * `parseReply` refuses a body that is neither JSON nor SSE, so a test fails on the reply itself
 * rather than on a member of `undefined` (#3156; the shared helpers' other cases are in
 * `vector-test-support.test.ts`).
 */
import { describe, expect, it } from 'vitest';
import { parseReply } from '../test-support/mcp-http.js';

describe('parseReply', () => {
	it('refuses a body that is neither JSON nor an SSE data line', () => {
		expect(() => parseReply('')).toThrow(/not a JSON or SSE reply/);
		expect(() => parseReply('Not Found')).toThrow(/not a JSON or SSE reply/);
	});
});
