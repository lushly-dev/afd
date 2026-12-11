import {
	MOUNTED_ASSET_LIMITS,
	MOUNTED_VIEW_LIMITS,
	MOUNTED_VIEWS_MAX,
} from '@lushly-dev/loam-kernel/mounted';
import { describe, expect, it } from 'vitest';
import type { RpcResponse } from './answer.js';
import { templateList, viewList, viewRead, withoutApprovals } from './rewrite.js';

const TOKEN = 'afdap1.secret.token';
const answer = (result: unknown): RpcResponse => ({ jsonrpc: '2.0', id: 1, result });
const heldBody = (message = 'Held') => ({
	success: false,
	error: { code: 'APPROVAL_REQUIRED', message, details: { approvalToken: TOKEN, ttl: 60 } },
});
const both = (body: unknown) => ({
	content: [{ type: 'text', text: JSON.stringify(body) }],
	structuredContent: body,
	isError: true,
});

describe('#3571: no approval token passes back (phase 5, 7.2)', () => {
	it("puts the relay's handle where the kernel reads the token, and nothing in the text beside it", () => {
		const kept: string[] = [];
		const rewritten = withoutApprovals({
			hold: (token) => {
				kept.push(token);
				return 'HANDLE';
			},
		})(answer(both(heldBody())));
		expect(kept).toEqual([TOKEN]);
		expect(JSON.stringify(rewritten)).not.toContain(TOKEN);
		const result = rewritten?.result as ReturnType<typeof both> & {
			structuredContent: ReturnType<typeof heldBody>;
		};
		expect(result.structuredContent.error.details).toEqual({ approvalToken: 'HANDLE', ttl: 60 });
		expect(JSON.parse(result.content[0]?.text ?? '').error.details).toEqual({ ttl: 60 });
	});

	it('reads the token from the text part when the answer has no structured content', () => {
		const { structuredContent: _none, ...textOnly } = both(heldBody());
		const rewritten = withoutApprovals({ hold: () => 'HANDLE' })(answer(textOnly));
		const result = rewritten?.result as ReturnType<typeof both>;
		expect(JSON.parse(result.content[0]?.text ?? '').error.details).toEqual({
			approvalToken: 'HANDLE',
			ttl: 60,
		});
	});

	it('removes it from every other answer: a command not released, a success, an error, a JSON text part', () => {
		expect(JSON.stringify(withoutApprovals()(answer(both(heldBody()))))).not.toContain(
			'approvalToken'
		);
		let asked = 0;
		const hold = () => {
			asked += 1;
			return 'HANDLE';
		};
		const success = both({ success: true, data: { deep: [{ approvalToken: TOKEN }] } });
		expect(JSON.stringify(withoutApprovals({ hold })(answer(success)))).not.toContain(
			'approvalToken'
		);
		expect(
			withoutApprovals({ hold })({
				jsonrpc: '2.0',
				id: 1,
				error: { code: 1, message: 'x', data: { approvalToken: TOKEN, kept: 1 } },
			})?.error?.data
		).toEqual({ kept: 1 });
		expect(asked).toBe(0);
	});

	it('passes nothing back of an answer that holds the token anywhere else', () => {
		const hold = () => 'HANDLE';
		expect(withoutApprovals({ hold })(answer(both(heldBody(`Approve ${TOKEN}`))))).toBeUndefined();
		expect(
			withoutApprovals({ hold })(answer({ ...both(heldBody()), _meta: { again: TOKEN } }))
		).toBeUndefined();
	});

	it('passes nothing back of an answer whose token is only in a second text part or an error, and is said again', () => {
		const parts = [
			{ type: 'text', text: JSON.stringify(heldBody()) },
			{ type: 'text', text: `Approve ${TOKEN}` },
		];
		expect(
			withoutApprovals()(answer({ isError: true, content: [{ type: 'text', text: '' }, ...parts] }))
		).toBeUndefined();
		expect(
			withoutApprovals()({
				jsonrpc: '2.0',
				id: 1,
				error: { code: 1, message: `Held: ${TOKEN}`, data: { approvalToken: TOKEN } },
			})
		).toBeUndefined();
	});

	it('passes nothing back that holds the token the request carried, in a result or an error', () => {
		const spent = withoutApprovals({ carried: TOKEN });
		expect(spent(answer(both({ success: true, data: { said: `ran ${TOKEN}` } })))).toBeUndefined();
		expect(
			spent({ jsonrpc: '2.0', id: 1, error: { code: 1, message: `Spent: ${TOKEN}` } })
		).toBeUndefined();
		expect(spent(answer(both({ success: true, data: 1 })))).toBeDefined();
	});

	it("passes an answer whose data is somebody's text about a token", () => {
		const note = JSON.stringify({ approvalToken: TOKEN, again: JSON.stringify(heldBody()) });
		const listed = answer({ ...both({ success: true, data: { note } }), isError: false });
		expect(withoutApprovals({ hold: () => 'HANDLE' })(listed)).toEqual(listed);
	});

	it('searches for a few tokens alone, and none too short to tell from text', () => {
		const held = (count: number) =>
			answer({
				isError: true,
				content: Array.from({ length: count }, (_, index) => ({
					type: 'text',
					text: JSON.stringify({
						success: false,
						error: {
							code: 'APPROVAL_REQUIRED',
							details: { approvalToken: `${TOKEN}.${String(index).padStart(6, '0')}` },
						},
					}),
				})),
			});
		expect(withoutApprovals()(held(4))).toBeDefined();
		expect(withoutApprovals()(held(5))).toBeUndefined();
		const short = answer(both({ success: true, data: { sent: 'n1' } }));
		expect(withoutApprovals({ carried: 'n1' })(short)).toEqual(short);
	});

	it('reads an answer with very many keys', () => {
		const data = Object.fromEntries(Array.from({ length: 200_000 }, (_, key) => [`k${key}`, 1]));
		expect(withoutApprovals({ carried: TOKEN })(answer({ data }))).toBeDefined();
	});

	it('leaves an answer with none as it was', () => {
		const plain = answer(both({ success: true, data: { text: '{"a": 1}' } }));
		expect(withoutApprovals()(plain)).toEqual(plain);
	});
});

describe("#3571: a resource's answer, by allow-list (phase 5, 9.3)", () => {
	const html = (extra: Record<string, unknown> = {}) => ({
		uri: 'ui://notes/board',
		mimeType: 'text/html;profile=mcp-app',
		text: '<p>hi</p>',
		...extra,
	});

	it('lists `ui://` views alone, each once, with three fields and no cursor, at most fifty', () => {
		const listed = viewList(true)(
			answer({
				nextCursor: 'more',
				_meta: { secret: 1 },
				resources: [
					{ uri: 'file:///etc/passwd', name: 'x' },
					{ uri: 'ui://a', name: 'A', mimeType: 'text/html', size: 3, _meta: { x: 1 } },
					{ uri: 'ui://a', name: 'again' },
					{ uri: 'ui://b' },
					null,
				],
			})
		);
		expect(listed?.result).toEqual({
			resultType: 'complete',
			ttlMs: 0,
			cacheScope: 'private',
			resources: [
				{ uri: 'ui://a', name: 'A', mimeType: 'text/html' },
				{ uri: 'ui://b', name: 'ui://b' },
			],
		});
		const many = Array.from({ length: 80 }, (_, index) => ({ uri: `ui://${index}`, name: 'n' }));
		const bounded = viewList(false)(answer({ resources: many }))?.result as {
			resources: unknown[];
		};
		expect(bounded.resources).toHaveLength(MOUNTED_VIEWS_MAX);
		expect(Object.keys(bounded)).toEqual(['resources']);
		expect(viewList(true)(answer({}))).toBeUndefined();
	});

	it('reads back the one view asked for, its text and its type alone', () => {
		const read = viewRead(
			'ui://notes/board',
			false
		)(answer({ contents: [html({ uri: 'ui://other' }), html({ _meta: { x: 1 } })], other: 1 }));
		expect(read?.result).toEqual({ contents: [html()] });
	});

	it.each([
		['another view', [html({ uri: 'ui://other' })]],
		['bytes', [html({ text: undefined, blob: 'AAAA' })]],
		['another type', [html({ mimeType: 'application/json' })]],
		['no type', [html({ mimeType: undefined })]],
		['more than 2 MiB', [html({ text: 'é'.repeat(MOUNTED_VIEW_LIMITS.bytes / 2 + 1) })]],
		['no contents', undefined],
	])('passes back nothing of %s', (_what, contents) => {
		expect(viewRead('ui://notes/board', true)(answer({ contents }))).toBeUndefined();
	});
});

describe("#4859: a resource template list's answer, by allow-list (phase 5, 9.3's amendment)", () => {
	it('passes back the templates the kernel counts alone, each once, with three fields and no cursor, at most fifty', () => {
		const listed = templateList(true)(
			answer({
				nextCursor: 'more',
				_meta: { secret: 1 },
				resourceTemplates: [
					{ uriTemplate: 'img://a/{id}', name: 'A', mimeType: 'image/png', _meta: { x: 1 } },
					{ uriTemplate: 'img://a/{id}', name: 'again' },
					{ uriTemplate: 'img://b/{id}' },
					{ uriTemplate: 'ui://a/{id}', name: 'a view' },
					{ uriTemplate: 'img://c/{+path}' },
					{ uriTemplate: 'img://d/{id,other}' },
					{ uriTemplate: 7 },
					null,
				],
			})
		);
		expect(listed?.result).toEqual({
			resultType: 'complete',
			ttlMs: 0,
			cacheScope: 'private',
			resourceTemplates: [
				{ uriTemplate: 'img://a/{id}', name: 'A', mimeType: 'image/png' },
				{ uriTemplate: 'img://b/{id}', name: 'img://b/{id}' },
			],
		});
		const many = Array.from({ length: 80 }, (_, index) => ({ uriTemplate: `img://${index}/{id}` }));
		const bounded = templateList(false)(answer({ resourceTemplates: many }))?.result as {
			resourceTemplates: unknown[];
		};
		expect(bounded.resourceTemplates).toHaveLength(MOUNTED_ASSET_LIMITS.templates);
		expect(Object.keys(bounded)).toEqual(['resourceTemplates']);
		expect(templateList(true)(answer({}))).toBeUndefined();
	});
});
