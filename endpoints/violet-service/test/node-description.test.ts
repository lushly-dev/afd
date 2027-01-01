import { beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { resetDatabase } from '../src/middleware/context.js';

const env = { ENVIRONMENT: 'development' };
const send = async (method: string, path: string, body?: unknown) => {
	const response = await createApp().request(
		path,
		{
			method,
			headers: { 'Content-Type': 'application/json' },
			...(body === undefined ? {} : { body: JSON.stringify(body) }),
		},
		env,
	);
	return { status: response.status, body: await response.json() };
};

describe('a node created over REST', () => {
	beforeEach(() => resetDatabase());

	it('keeps the tags it was given', async () => {
		const created = await send('POST', '/api/v1/nodes', { name: 'Shop', tags: ['web'] });
		expect(created.status).toBe(201);
		const read = await send('GET', `/api/v1/nodes/${created.body.data.node.id}`);
		expect(read.body.data.node.tags).toEqual(['web']);
	});

	it('keeps the description it was given', async () => {
		const created = await send('POST', '/api/v1/nodes', {
			name: 'Shop',
			description: 'Tokens for the shop',
		});
		expect(created.status).toBe(201);
		const read = await send('GET', `/api/v1/nodes/${created.body.data.node.id}`);
		expect(JSON.stringify(read.body.data.node)).toContain('Tokens for the shop');
	});

	it('updates just the description and keeps the other fields', async () => {
		await send('POST', '/api/v1/nodes', { name: 'Shop', description: 'Original' });
		const updated = await send('PATCH', '/api/v1/nodes/shop', { description: 'Revised' });
		expect(updated.status).toBe(200);
		expect(updated.body.data.changedFields).toEqual(['description']);
		const read = await send('GET', '/api/v1/nodes/shop');
		expect(read.body.data.node).toMatchObject({ name: 'Shop', description: 'Revised' });
	});

	it('reads a node without a description as before', async () => {
		await send('POST', '/api/v1/nodes', { name: 'Shop' });
		const read = await send('GET', '/api/v1/nodes/shop');
		expect(read.status).toBe(200);
		expect(read.body.data.node).not.toHaveProperty('description');
	});

	it('continues to ignore non-string descriptions on PATCH', async () => {
		await send('POST', '/api/v1/nodes', { name: 'Shop' });
		const updated = await send('PATCH', '/api/v1/nodes/shop', { description: null, name: 'Store' });
		expect(updated.status).toBe(200);
		expect(updated.body.data.node.name).toBe('Store');
		expect(updated.body.data.node).not.toHaveProperty('description');
	});

	it('documents optional descriptions on both writes', async () => {
		const { body } = await send('GET', '/api/v1/openapi/spec.json');
		for (const schema of [
			body.components.schemas.CreateNodeInput,
			body.components.schemas.UpdateNodeInput,
		]) {
			expect(schema.properties.description).toEqual({ type: 'string' });
			expect(schema.required ?? []).not.toContain('description');
		}
	});
});
