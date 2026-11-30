/**
 * The shared vector-test helpers in `packages/core/test-support/` (#3156): a helper that passes a
 * wrong case, or skips one it should run, would hide a defect in every vector suite that uses it.
 */
import { describe, expect, it } from 'vitest';
import {
	listen,
	MODERN,
	parseReply,
	postJsonRpc,
	postModern,
	runCleanups,
	toolResult,
	useCleanups,
} from '../test-support/mcp-http.js';
import {
	caseRows,
	expectNoGap,
	expectResult,
	gapFor,
	LANGUAGE,
	loadSpec,
	loadVectors,
	namedCases,
} from '../test-support/vectors.js';

describe('loadVectors and loadSpec', () => {
	it('reads a vector file with or without .json, and a file elsewhere under spec/', () => {
		const codes = loadVectors<{ codes: unknown[] }>('error-codes');
		expect(codes.codes.length).toBeGreaterThan(0);
		expect(loadVectors('error-codes.json')).toEqual(codes);
		expect(loadSpec<{ $schema?: string }>('schema/error.json')).toHaveProperty('properties');
	});
});

describe('gapFor and expectNoGap', () => {
	it('reads only this language', () => {
		expect(LANGUAGE).toBe('typescript');
		expect(gapFor({ gaps: { python: 'later' } })).toBeUndefined();
		expect(gapFor({ gaps: { typescript: 'later' } })).toBe('later');
		expect(gapFor({})).toBeUndefined();
	});

	it('fails on a TypeScript gap, and with everyLanguage on any gap', () => {
		expect(() => expectNoGap({ gaps: { python: 'later' } })).not.toThrow();
		expect(() => expectNoGap({ gaps: { typescript: 'later' } })).toThrow();
		expect(() => expectNoGap({ gaps: { python: 'later' } }, { everyLanguage: true })).toThrow();
		expect(() => expectNoGap({}, { everyLanguage: true })).not.toThrow();
	});
});

describe('namedCases', () => {
	it('names a case by name, else description, else id, and refuses one with none', () => {
		const rows = namedCases([{ name: 'a' }, { description: 'b' }, { id: 'c' }]);
		expect(rows.map((row) => row.name)).toEqual(['a', 'b', 'c']);
		expect(() => namedCases([{ other: 1 }])).toThrow(/no name, description or id/);
		expect(namedCases([{ k: 'x' }], { name: (item) => item.k })[0]?.name).toBe('x');
	});

	it('skips a case by name, with its reason in the title', () => {
		const [run, skipped] = namedCases([{ name: 'a' }, { name: 'b' }], { skip: { b: 'not yet' } });
		expect(run).toMatchObject({ name: 'a', title: 'a', skip: undefined });
		expect(skipped).toMatchObject({ name: 'b', title: 'b (not yet)', skip: 'not yet' });
	});

	it('refuses a skipped name the section no longer has', () => {
		expect(() => namedCases([{ name: 'a' }], { skip: { gone: 'was flaky' } })).toThrow(
			/no longer in the file: "gone"/
		);
	});

	it('skips by rule, and a skip by name wins over the rule', () => {
		const rows = namedCases([{ name: 'a' }, { name: 'b' }], {
			skip: { a: 'by name' },
			skipWhen: () => 'by rule',
		});
		expect(rows.map((row) => row.skip)).toEqual(['by name', 'by rule']);
	});

	it('gives it.each rows of name and case', () => {
		const item = { name: 'a' };
		expect(caseRows([item])).toEqual([['a', item]]);
	});
});

describe('expectResult', () => {
	const failed = { success: false, error: { code: 'TIMEOUT', retryable: true } };

	it('checks the members the case names, and only those', () => {
		expect(() => expectResult(failed, { code: 'TIMEOUT', retryable: true })).not.toThrow();
		expect(() => expectResult(failed, {})).not.toThrow();
		expect(() => expectResult(failed, { code: 'NOT_FOUND' })).toThrow();
		expect(() => expectResult(failed, { retryable: false })).toThrow();
		expect(() => expectResult(failed, { success: true })).toThrow();
	});

	it('takes a code to mean the call failed', () => {
		expect(() =>
			expectResult({ success: true, error: { code: 'TIMEOUT' } }, { code: 'TIMEOUT' })
		).toThrow();
	});

	it('compares data as a subset by default and exactly with data: equal', () => {
		const result = { success: true, data: { a: 1, b: 2 } };
		expect(() => expectResult(result, { data: { a: 1 } })).not.toThrow();
		expect(() => expectResult(result, { data: { a: 1 } }, { data: 'equal' })).toThrow();
		expect(() => expectResult(result, { data: { a: 1, b: 2 } }, { data: 'equal' })).not.toThrow();
		expect(() => expectResult(result, { data: { a: 2 } })).toThrow();
	});

	it('compares primitive and null data exactly', () => {
		expect(() => expectResult({ success: true, data: 3 }, { data: 3 })).not.toThrow();
		expect(() => expectResult({ success: true, data: 3 }, { data: 4 })).toThrow();
		expect(() => expectResult({ success: true, data: {} }, { data: null })).toThrow();
	});
});

describe('parseReply and toolResult', () => {
	it('reads JSON, then an SSE data line', () => {
		expect(parseReply('{"id":1}')).toEqual({ id: 1 });
		expect(parseReply('event: message\ndata: {"id":2}\n\n')).toEqual({ id: 2 });
	});

	it('unwraps the first text, or structuredContent when asked', () => {
		const result = { content: [{ text: '{"success":true}' }], structuredContent: { from: 's' } };
		expect(toolResult(result)).toEqual({ success: true });
		expect(toolResult(result, { structured: true })).toEqual({ from: 's' });
		expect(toolResult({ ...result, structuredContent: null }, { structured: true })).toEqual({
			success: true,
		});
		expect(toolResult({ content: [] })).toEqual({});
		expect(toolResult({ content: [] }, { fallback: 'null' })).toBeNull();
	});
});

describe('listen, postJsonRpc and postModern', () => {
	const cleanups = useCleanups();

	it('disposes and closes the server when its cleanup runs', async () => {
		let disposed = false;
		const local: Array<() => unknown> = [];
		const url = await listen(
			{ push: (...added) => void local.push(...added) },
			(_request, response) => response.end('{}'),
			{ dispose: () => (disposed = true) }
		);
		expect((await postJsonRpc(url, {})).status).toBe(200);
		await runCleanups(local);
		expect(disposed).toBe(true);
		await expect(postJsonRpc(url, {})).rejects.toThrow();
	});

	it('serves a handler and posts JSON-RPC with the modern headers and _meta', async () => {
		const seen: Array<{ headers: Record<string, unknown>; body: unknown }> = [];
		const url = await listen(
			cleanups,
			async (request, response) => {
				let text = '';
				for await (const chunk of request) text += chunk;
				seen.push({ headers: request.headers, body: JSON.parse(text) });
				response.writeHead(200, { 'Content-Type': 'text/event-stream' });
				response.end(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: 1 })}\n\n`);
			},
			{ path: '/mcp' }
		);
		expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/);

		const plain = await postJsonRpc(url, { jsonrpc: '2.0', id: 1, method: 'ping' });
		expect(plain).toMatchObject({ status: 200, body: { id: 1 } });
		expect(seen[0]?.headers.accept).not.toContain('text/event-stream');

		await postModern(
			url,
			'tools/call',
			{ name: 'item-get', _meta: { own: 1 } },
			{ meta: { x: 2 } }
		);
		const modern = seen[1] as { headers: Record<string, unknown>; body: { params: never } };
		expect(modern.headers).toMatchObject({
			'mcp-protocol-version': MODERN,
			'mcp-method': 'tools/call',
			'mcp-name': 'item-get',
		});
		expect(modern.body.params).toEqual({
			name: 'item-get',
			_meta: {
				'io.modelcontextprotocol/protocolVersion': MODERN,
				'io.modelcontextprotocol/clientCapabilities': {},
				'io.modelcontextprotocol/clientInfo': { name: 'test', version: '0' },
				own: 1,
				x: 2,
			},
		});

		await postModern(url, 'tools/list', { a: 1 }, { rawParams: true });
		expect(seen[2]?.headers['mcp-name']).toBeUndefined();
		expect(seen[2]?.body).toMatchObject({ params: { a: 1 } });
		expect(seen[2]?.body).not.toHaveProperty('params._meta');
	});
});
