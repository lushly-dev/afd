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
		expect(fileArgumentsOf(marked('a', 'b'))).toEqual(['a', 'b']);
		for (const schema of [
			undefined,
			{},
			{ properties: [] },
			{ properties: { a: { type: 'object' }, b: { 'x-mcp-file': true }, c: null } },
			{ properties: { a: { type: 'object', properties: { b: { 'x-mcp-file': {} } } } } },
		])
			expect(fileArgumentsOf(schema)).toEqual([]);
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
		expect(fileArgumentsOf(shared)).toEqual(['a', 'b']);
		// What is no file is the server's to judge: none, or the id of one it holds.
		for (const b of [null, 'img_1'])
			expect(takeFiles(shared, { b })).toEqual({ input: { b }, files: new Map() });
		// A server's schema that refers to itself over and over is read once, and one that is no schema marks nothing.
		const X = { anyOf: Array.from({ length: 1_000 }, () => ({ $ref: '#/$defs/X' })) };
		const reads = vi.spyOn(Object, 'hasOwn');
		const hostile = Object.fromEntries(X.anyOf.map((each, index) => [`p${index}`, each]));
		expect(fileArgumentsOf({ $defs: { X }, properties: hostile })).toEqual([]);
		expect(reads).toHaveBeenCalledTimes(1);
		reads.mockRestore();
		expect(fileArgumentsOf({ properties: { a: { $ref: { toString: 1 } } } })).toEqual([]);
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
