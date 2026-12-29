/**
 * P5-B3 (phase 5 specification, 9.3's amendment for #4860): what a mounted view's caller does beside the kernel's own
 * gates, over a host that records what it is asked to run. The whole route is `late/mounted-view-calls.test.ts`'s.
 */

import { success } from '@lushly-dev/afd-core';
import { describe, expect, it, vi } from 'vitest';
import { createKernelLimits } from '../limits.js';
import { CALL_BURST } from './call-rate.js';
import type { CatalogCommandV1 } from './mounted.js';
import { createViewCaller, fileArgumentsOf, takeFiles } from './mounted-call.js';
import { VIEW_TASK } from './mounted-view-task.js';

const PNG = btoa(String.fromCharCode(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0));
const JPEG = btoa(String.fromCharCode(0xff, 0xd8, 0xff));
const marked = (...names: string[]) => ({
	type: 'object',
	properties: Object.fromEntries(names.map((name) => [name, { type: 'object', 'x-mcp-file': {} }])),
});

describe('P5-B3: a mounted view’s caller (#4860)', () => {
	it('takes as files only the top-level arguments a schema marks', () => {
		const names = (schema: unknown) => [...fileArgumentsOf(schema).keys()];
		expect(names(marked('a', 'b'))).toEqual(['a', 'b']);
		for (const schema of [
			undefined,
			{},
			{ properties: [] },
			{ properties: { a: { type: 'object' }, b: { 'x-mcp-file': true }, c: null } },
			{ properties: { a: { type: 'object', properties: { b: { 'x-mcp-file': {} } } } } },
		])
			expect(names(schema)).toEqual([]);
		// Marked through a shared definition or a branch, as a nullable or a reused one is written; a loop ends.
		const $defs = {
			Picture: { type: 'object', 'x-mcp-file': {} },
			Loop: { $ref: '#/$defs/Loop' },
		};
		const shared = {
			$defs,
			properties: {
				a: { $ref: '#/$defs/Picture' },
				b: { anyOf: [{ $ref: '#/$defs/Picture' }, { type: 'null' }] },
				c: { $ref: '#/$defs/Loop' },
				d: { $ref: '#/$defs/constructor' },
			},
		};
		expect(names(shared)).toEqual(['a', 'b']);
		// What is no file is the server's to judge: none, or the id of one it holds.
		for (const b of [null, 'img_1'])
			expect(takeFiles(shared, { b })).toEqual({ input: { b }, files: new Map() });
		// A server's schema that refers to itself over and over is read once, and one that is no schema marks nothing.
		const X = { anyOf: Array.from({ length: 1_000 }, () => ({ $ref: '#/$defs/X' })) };
		const reads = vi.spyOn(Object, 'hasOwn');
		const hostile = Object.fromEntries(X.anyOf.map((each, index) => [`p${index}`, each]));
		expect(names({ $defs: { X }, properties: hostile })).toEqual([]);
		expect(reads).toHaveBeenCalledTimes(1);
		reads.mockRestore();
		expect(names({ properties: { a: { $ref: { toString: 1 } } } })).toEqual([]);
		// Unmarked, the same value is an ordinary argument: kept whole, and so held to `inputBytes`.
		const given = { a: { mimeType: 'image/png', data: PNG } };
		expect(takeFiles({}, given)).toEqual({ input: given, files: new Map() });
	});

	it('names each file itself, and counts them together against 8 MiB', () => {
		const taken = takeFiles(marked('a', 'b', 'unsent'), {
			b: { mimeType: 'image/jpeg', data: JPEG, name: '/b' },
			a: { mimeType: 'image/png', data: PNG },
		});
		expect(taken.input).toEqual({
			a: { id: 'file-1', name: 'file-1.png', mimeType: 'image/png', size: 9 },
			b: { id: 'file-2', name: 'file-2.jpeg', mimeType: 'image/jpeg', size: 3 },
		});
		expect([...taken.files]).toEqual([
			['a', PNG],
			['b', JPEG],
		]);
		const five = { mimeType: 'image/png', data: `${PNG}${'A'.repeat(4 * 1_800_000)}` };
		expect(() => takeFiles(marked('a', 'b'), { a: five, b: five })).toThrow(
			expect.objectContaining({ code: 'INPUT_TOO_LARGE' })
		);
	});

	it('misses no mark behind definitions that refer to each other (#6453)', () => {
		const names = (schema: unknown) => [...fileArgumentsOf(schema).keys()];
		// Whichever is read first, and wherever the mark is.
		const [A, B, mark] = [{ $ref: '#/$defs/A' }, { $ref: '#/$defs/B' }, { 'x-mcp-file': {} }];
		for (const anyOf of [
			[mark, B],
			[B, mark],
		])
			for (const properties of [
				{ a: A, b: B },
				{ b: B, a: A },
			])
				expect(
					names({ $defs: { A: { anyOf }, B: { anyOf: [A, { type: 'null' }] } }, properties }).sort()
				).toEqual(['a', 'b']);
		// A chain of any length is followed to its end.
		const chain = Object.fromEntries(
			Array.from({ length: 50_000 }, (_, at) => [`d${at}`, { $ref: `#/$defs/d${at + 1}` }])
		);
		const long = { ...chain, d50000: mark };
		expect(names({ $defs: long, properties: { a: { $ref: '#/$defs/d0' } } })).toEqual(['a']);
	});

	it('takes plain bytes where the mark names them, and nowhere else (#6453)', () => {
		const PLAIN = 'application/octet-stream';
		const of = (property: unknown, $defs?: unknown) => ({ $defs, properties: { part: property } });
		const asks = { 'x-mcp-file': { accept: ['image/png', PLAIN] } };
		// The middle of a file, which starts as nothing does, and an empty one.
		const part = { mimeType: PLAIN, data: btoa('\0ny'), name: '../film.mp4' };
		const shared = { Part: asks, Picture: { 'x-mcp-file': {} } };
		for (const schema of [
			of(asks),
			of({ $ref: '#/$defs/Part' }, shared),
			of({ anyOf: [{ type: 'null' }, { $ref: '#/$defs/Part' }] }, shared),
			// A mark that names them holds beside one that does not, whichever is first.
			of({ oneOf: [{ $ref: '#/$defs/Picture' }, { $ref: '#/$defs/Part' }] }, shared),
			of({ oneOf: [{ $ref: '#/$defs/Part' }, { $ref: '#/$defs/Picture' }] }, shared),
			of({ allOf: [{ $ref: '#/$defs/Picture' }, { $ref: '#/$defs/Part' }] }, shared),
		]) {
			expect(takeFiles(schema, { part, at: 3 })).toEqual({
				input: { part: { id: 'file-1', name: 'file-1.bin', mimeType: PLAIN, size: 3 }, at: 3 },
				files: new Map([['part', part.data]]),
			});
			expect(takeFiles(schema, { part: { ...part, data: '' } }).input.part).toMatchObject({
				size: 0,
			});
			// A picture is still held to its own signature there, and any other type is still refused.
			expect(() => takeFiles(schema, { part: { mimeType: 'image/png', data: part.data } })).toThrow(
				'do not start as image/png'
			);
			expect(() => takeFiles(schema, { part: { ...part, mimeType: 'video/mp4' } })).toThrow(
				'its type is not'
			);
			// The type is compared as a picture's is.
			const loud = { ...part, mimeType: 'Application/Octet-Stream ' };
			expect(takeFiles(schema, { part: loud }).input.part).toMatchObject({ mimeType: PLAIN });
		}
		// The argument's own mark holds over the one it refers to.
		for (const accept of [
			undefined,
			PLAIN,
			['*/*'],
			['application/*'],
			['image/png', { type: PLAIN }],
		])
			expect(() =>
				takeFiles(of({ 'x-mcp-file': { accept }, $ref: '#/$defs/Part' }, shared), { part })
			).toThrow('its type is not');
		// The same bounds as a picture's, in words for a file that has more parts.
		const most = 'A'.repeat(Math.ceil((8 * 1024 * 1024) / 3) * 4);
		for (const [data, message, suggestion] of [
			[most, 'larger than 8 MiB', 'a larger file in parts'],
			[`${part.data}\n`, 'not base64', 'Encode the bytes'],
		] as const)
			expect(() => takeFiles(of(asks), { part: { ...part, data } })).toThrow(
				expect.objectContaining({
					code: 'VIEW_CALL_REFUSED',
					message: expect.stringContaining(message),
					suggestion: expect.stringContaining(suggestion),
				})
			);
	});

	it('says which type to send, where a tool takes plain bytes and where it takes pictures alone (#6453)', () => {
		const part = { mimeType: 'video/mp4', data: btoa('film') };
		for (const [accept, suggestion] of [
			[['application/octet-stream'], 'Send any other file with the type application/octet-stream'],
			[['image/png'], 'Use one of image/png'],
		] as const)
			expect(() =>
				takeFiles({ properties: { part: { 'x-mcp-file': { accept } } } }, { part })
			).toThrow(expect.objectContaining({ suggestion: expect.stringContaining(suggestion) }));
	});

	it('answers a plain MCP tool’s own content, and refuses a call over the instance’s rate', async () => {
		const runAs = vi.fn(async (name: string) =>
			name === 'app-limit-refuse'
				? { success: false, error: { code: 'RATE_LIMITED', message: 'Over' } }
				: success(data)
		);
		let data: Record<string, unknown> = { content: [{ type: 'text', text: 'hello' }] };
		let plain = true;
		const call = createViewCaller({
			instance: 'plain',
			host: {
				limits: createKernelLimits(),
				runAs,
				clock: () => 5,
				owners: () => new Map(),
			} as never,
			catalog: () => [
				{
					name: 'plain-say',
					tool: 'say',
					expose: { palette: true, agent: false },
				} as CatalogCommandV1,
			],
			refusal: () => undefined,
			plain: () => plain,
		});
		const scope = { workspace: 'personal' };
		expect(
			await call(
				{
					name: 'say',
					_meta: { 'dev.loam/callerKind': 'agent', 'dev.loam/workspaceFolder': 'other' },
				},
				scope
			)
		).toEqual({
			content: [{ type: 'text', text: 'hello' }],
			isError: false,
		});
		expect(runAs).toHaveBeenLastCalledWith('plain-say', {}, undefined, {
			caller: 'plain',
			surface: 'view',
			scope,
			[VIEW_TASK]: 'plain',
		});
		// Loam alone says who is calling: a page that sets either value reaches nothing (#5639).
		const before = runAs.mock.calls.length;
		for (const key of ['dev.loam/account', 'dev.loam/callingApp'])
			await expect(
				call({ name: 'say', _meta: { [key]: { state: 'signed-out' } } }, scope)
			).rejects.toMatchObject({ code: 'VIEW_CALL_REFUSED' });
		expect(runAs.mock.calls.length).toBe(before);
		data = { ...data, structuredContent: { id: 'img_1' } };
		expect(await call({ name: 'say' }, scope)).toEqual({ ...data, isError: false });
		// One the server answered as a `CommandResult` of its own keeps every field.
		data = { content: ['a'], id: 'img_1' };
		expect(await call({ name: 'say' }, scope)).toMatchObject({
			structuredContent: { success: true, data },
		});
		// A name that is no text is refused as any other unknown one.
		await expect(call({ name: { toString: 1 } }, scope)).rejects.toMatchObject({
			code: 'VIEW_CALL_REFUSED',
			suggestion: expect.any(String),
		});
		// An AFD instance's answer is its `CommandResult`.
		plain = false;
		expect(await call({ name: 'say' }, scope)).toMatchObject({
			structuredContent: { success: true },
		});
		for (let index = 5; index < CALL_BURST; index++) await call({ name: 'say' }, scope);
		expect(await call({ name: 'say' }, scope)).toMatchObject({
			isError: true,
			structuredContent: { error: { code: 'RATE_LIMITED' } },
		});
		expect(runAs).toHaveBeenLastCalledWith(
			'app-limit-refuse',
			expect.objectContaining({ command: 'plain-say', limit: 'callsPerSecond' }),
			undefined,
			{ caller: 'plain' }
		);
	});
});
