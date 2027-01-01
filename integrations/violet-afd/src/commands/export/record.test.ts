/**
 * @fileoverview violet-export-record: a tree recorded as files for a repository's history, including
 * what violet-export-tree refuses (Hosted Violet phase E1, #3633)
 */

import { createMemoryDatabase } from '@lushly-dev/violet-core/engine';
import type { NodeType } from '@lushly-dev/violet-core/types';
import { beforeEach, describe, expect, it } from 'vitest';
import { importTreeCommand } from '../import/tree.js';
import { nodeCreateCommand } from '../node/create.js';
import type { CommandContext } from '../registry.js';
import { tokenAddCommand } from '../token/add.js';
import { tokenCopyCommand } from '../token/copy.js';
import { tokenOverrideCommand } from '../token/override.js';
import { tokenResetCommand } from '../token/reset.js';
import { tokenSubtractCommand } from '../token/subtract.js';
import { exportRecordCommand } from './record.js';
import { exportTreeCommand } from './tree.js';

async function record(context: CommandContext, rootId?: string) {
	const result = await exportRecordCommand.handler(rootId ? { rootId } : {}, context);
	if (!result.success || !result.data) throw new Error(result.error?.message);
	return result.data;
}

function byNode(data: { files: Array<{ node: string; content: string }> }) {
	return Object.fromEntries(data.files.map((file) => [file.node, JSON.parse(file.content)]));
}

describe('violet-export-record command', () => {
	let context: CommandContext;

	beforeEach(async () => {
		context = { db: createMemoryDatabase(), actor: 'test' };
		const create = (name: string, type: NodeType, parentId: string | null) =>
			nodeCreateCommand.handler({ name, type, parentId }, context);
		await create('base', 'shared', null);
		await create('client', 'product', 'base');
		await create('client-dark', 'theme', 'client');
		await create('brand', 'shared', null);

		const add = (nodeId: string, tokenId: string, value: string, type?: string) =>
			tokenAddCommand.handler(
				{ nodeId, tokenId, value, ...(type ? { metadata: { type } } : {}) },
				context,
			);
		await add('base', 'color.surface', '#ffffff', 'color');
		await add('base', 'color.text', '#111111', 'color');
		await add('base', 'size.gap', '8px');
		await add('brand', 'color.accent', '#5b3fd1', 'color');
		await tokenOverrideCommand.handler(
			{ nodeId: 'client', tokenId: 'color.surface', value: '#fafafa' },
			context,
		);
		await tokenSubtractCommand.handler({ nodeId: 'client', tokenId: 'size.gap' }, context);
		await tokenResetCommand.handler(
			{
				nodeId: 'client-dark',
				tokenId: 'color.surface',
				toAncestor: 'base',
				reason: 'Back to the base',
			},
			context,
		);
		await tokenCopyCommand.handler(
			{
				nodeId: 'client-dark',
				tokenId: 'color.accent',
				fromNode: 'brand',
				asTokenId: 'color.link',
			},
			context,
		);
	});

	it('includes node descriptions in the history record', async () => {
		await context.db.updateNode('client', { description: 'Client tokens' });
		const files = byNode(await record(context));
		expect(files.client.node.description).toBe('Client tokens');
	});

	it('records a tree holding a subtract, a reset and a copy, which violet-export-tree refuses', async () => {
		const refused = await exportTreeCommand.handler({}, context);
		expect(refused.success).toBe(false);
		expect(refused.error?.code).toBe('OPERATION_NOT_ALLOWED');

		const data = await record(context);
		expect(data.format).toBe(1);
		// In code-point order of the file names, the same on every machine
		expect(data.files.map((file) => file.name)).toEqual([
			'base.record.json',
			'brand.record.json',
			'client-dark.record.json',
			'client.record.json',
		]);
		const files = byNode(data);

		expect(files.client.operations.map((op: { type: string }) => op.type)).toEqual([
			'override',
			'subtract',
		]);
		expect(files.client.tokens).toEqual({ 'color.surface': '#fafafa', 'color.text': '#111111' });

		expect(files['client-dark'].operations).toMatchObject([
			{ type: 'reset', tokenId: 'color.surface', toAncestor: 'base', reason: 'Back to the base' },
			{ type: 'copy', tokenId: 'color.accent', fromNode: 'brand', asTokenId: 'color.link' },
		]);
		expect(files['client-dark'].tokens).toEqual({
			'color.link': '#5b3fd1',
			'color.surface': '#ffffff',
			'color.text': '#111111',
		});
		expect(files['client-dark'].node).toMatchObject({
			id: 'client-dark',
			parentId: 'client',
			type: 'theme',
			includes: [],
		});
		expect(files.base.operations[0]).toMatchObject({
			type: 'add',
			tokenId: 'color.surface',
			value: '#ffffff',
			metadata: { type: 'color' },
		});
		expect(data.files.every((file) => file.content.endsWith('}\n'))).toBe(true);
	});

	it('gives the same bytes for an unchanged tree, so a scheduled run commits nothing', async () => {
		const first = await record(context);
		const second = await record(context);
		expect(second).toEqual(first);
	});

	it("shows a base change in each descendant's resolved values", async () => {
		const before = byNode(await record(context));
		await tokenOverrideCommand.handler(
			{ nodeId: 'base', tokenId: 'color.text', value: '#222222' },
			context,
		);
		const after = byNode(await record(context));
		for (const node of ['client', 'client-dark']) {
			expect(before[node].tokens['color.text']).toBe('#111111');
			expect(after[node].tokens['color.text']).toBe('#222222');
		}
		expect(after.brand).toEqual(before.brand);
	});

	it('records one subtree, and refuses a node that does not exist', async () => {
		const data = await record(context, 'client');
		expect(data.files.map((file) => file.node)).toEqual(['client-dark', 'client']);

		const missing = await exportRecordCommand.handler({ rootId: 'nope' }, context);
		expect(missing.success).toBe(false);
		expect(missing.error?.code).toBe('NODE_NOT_FOUND');
		expect(missing.error?.suggestion).toBeTruthy();
	});
	it('is refused by violet-import-tree, which would read its fields as tokens', async () => {
		const [file] = (await record(context, 'client-dark')).files;
		const fresh: CommandContext = { db: createMemoryDatabase(), actor: 'test' };
		const result = await importTreeCommand.handler(
			{ files: [{ name: file.name, content: file.content }] },
			fresh,
		);
		expect(result.success).toBe(false);
		expect(result.error?.code).toBe('VALIDATION_ERROR');
		expect(result.error?.suggestion).toContain('violet-export-tree');
		expect(await fresh.db.listNodes()).toEqual([]);
	});

	it('records a node whose values cannot be resolved, with its settings and operations', async () => {
		// Each node includes the one before it, past the resolver's depth limit
		await nodeCreateCommand.handler(
			{ id: 'chain-0', name: 'chain-0', type: 'shared', parentId: null },
			context,
		);
		await tokenAddCommand.handler(
			{ nodeId: 'chain-0', tokenId: 'size.unit', value: '4px' },
			context,
		);
		for (let n = 1; n <= 65; n++) {
			const created = await nodeCreateCommand.handler(
				{
					id: `chain-${n}`,
					name: `chain-${n}`,
					type: 'shared',
					parentId: null,
					includes: [`chain-${n - 1}`],
				},
				context,
			);
			expect(created.success, created.error?.message).toBe(true);
		}
		const files = byNode(await record(context, 'chain-65'));
		expect(files['chain-65'].tokens).toBeNull();
		expect(files['chain-65'].unresolved).toContain('depth');
		expect(files['chain-65'].node.includes).toEqual(['chain-64']);
	});

	it('cuts and hashes a file name too long for a file system, keeping it unique', async () => {
		const long = `node-${'x'.repeat(240)}`;
		for (const id of [long, `${long}y`]) {
			await nodeCreateCommand.handler({ id, name: id, type: 'shared', parentId: null }, context);
		}
		const data = await record(context);
		const names = data.files
			.filter((file) => file.node.startsWith('node-x'))
			.map((file) => file.name);
		expect(names).toHaveLength(2);
		expect(new Set(names).size).toBe(2);
		for (const name of names) {
			expect(Buffer.byteLength(name)).toBeLessThanOrEqual(255);
			expect(name).toMatch(/^[A-Za-z0-9._-]+\.record\.json$/);
		}
	});

	it("never writes a reference a bound key's copy could not follow", async () => {
		await nodeCreateCommand.handler(
			{ id: 'client-b', name: 'client-b', type: 'custom', parentId: 'base' },
			context,
		);
		await tokenAddCommand.handler(
			{ nodeId: 'client-b', tokenId: 'color.b.secret', value: '#123456' },
			context,
		);
		await tokenAddCommand.handler(
			{ nodeId: 'client-b', tokenId: 'color.b.alias', value: { ref: 'color.b.secret' } as never },
			context,
		);
		await tokenCopyCommand.handler(
			{
				nodeId: 'client',
				tokenId: 'color.b.alias',
				fromNode: 'client-b',
				asTokenId: 'color.a.alias',
			},
			context,
		);
		const boundContext: CommandContext = {
			...context,
			scope: { key: 'client-build', node: 'client', scopes: ['export:read'] },
		};
		const data = await record(boundContext);
		const files = byNode(data);
		expect(files.client.tokens['color.a.alias']).toEqual({ unresolvedReference: true });
		expect(JSON.stringify(data)).not.toContain('color.b.secret');
		expect(JSON.stringify(data)).not.toContain('client-b');
		// An unbound caller sees the stored value as it is
		expect(byNode(await record(context, 'client')).client.tokens['color.a.alias']).toEqual({
			ref: 'color.b.secret',
		});
	});

	it('includes protected: true on protected nodes and omits it on unprotected ones (#3633)', async () => {
		await context.db.updateNode('base', { protected: true });
		const files = byNode(await record(context));
		expect(files.base.node.protected).toBe(true);
		expect(files.client.node.protected).toBeUndefined();
	});
});
