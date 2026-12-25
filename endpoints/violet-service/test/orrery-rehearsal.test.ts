/** Simulated Orrery token migration. Both sides run public AFD code. Neither models a legacy reader. */
import { beforeAll, describe, expect, it, vi } from 'vitest';
import type { Bindings } from '../src/types.js';

const files = [
	{
		name: 'orbit.tokens.json',
		content: JSON.stringify({
			color: {
				ink: { $type: 'color', $value: '#112233' },
				label: { $type: 'color', $value: '#112233' },
			},
		}),
	},
	{
		name: 'night.tokens.json',
		content: JSON.stringify({
			$extensions: { 'dev.lushly.violet': { parent: 'orbit', type: 'theme' } },
			color: { ink: { $type: 'color', $value: '#EEEEEE' } },
		}),
	},
];

type Item = { id: string; value: string };
const expected = {
	orbit: [
		{ id: 'color.ink', value: '#112233' },
		{ id: 'color.label', value: '#112233' },
	],
	night: [
		{ id: 'color.ink', value: '#EEEEEE' },
		{ id: 'color.label', value: '#112233' },
	],
};

function checkItems(items: Item[], wanted: Item[]) {
	// Preserve repeats. A map keyed by id would hide duplicates.
	const ordered = items
		.map(({ id, value }) => ({ id, value }))
		.sort((a, b) => a.id.localeCompare(b.id));
	expect(ordered).toStrictEqual(wanted);
}

async function loadService() {
	// createApp alone shares the module's memory database. Keep each app's own module graph.
	vi.resetModules();
	return import('../src/app.js');
}

// Load both graphs while the file is collected, as a static import would: loading is nearly all of
// the setup, and on a busy machine it outran the hook's time limit (#5735).
const sourceService = await loadService();
const targetService = await loadService();

function instance({ createApp }: typeof sourceService) {
	const app = createApp();
	const env: Bindings = {
		ENVIRONMENT: 'test',
		USE_MEMORY_DATABASE: true,
		API_KEY_BOOTSTRAP: [
			{
				token: 'simulated-key',
				data: { id: 'fixture', name: 'Fixture', createdAt: '2026-01-01T00:00:00Z', scopes: ['*'] },
			},
		],
	};
	const headers = { 'X-API-Key': 'simulated-key', 'Content-Type': 'application/json' };

	async function command(command: string, input: object = {}) {
		return app.request(
			'/api/v1/command',
			{
				method: 'POST',
				headers,
				body: JSON.stringify({ command, input }),
			},
			env,
		);
	}

	async function snapshot(commandName: 'violet-export-tree' | 'violet-export-record') {
		const response = await command(commandName);
		expect(response.status).toBe(200);
		const body = (await response.json()) as {
			success: boolean;
			data: { files: Array<{ node: string; name: string; content: string }>; dropped?: unknown[] };
		};
		expect(body.success).toBe(true);
		if (commandName === 'violet-export-tree') expect(body.data.dropped).toEqual([]);
		expect(Array.isArray(body.data.files)).toBe(true);
		return body.data.files;
	}

	async function read() {
		await Promise.all(
			Object.entries(expected).map(async ([nodeId, wanted]) => {
				const response = await app.request(`/api/v1/nodes/${nodeId}/tokens`, { headers }, env);
				expect(response.status).toBe(200);
				const body = (await response.json()) as {
					data: { tokens: Array<Item & { resolvedValue: string }> };
				};
				expect(body).toMatchObject({ success: true, data: { nodeId, total: wanted.length } });
				checkItems(body.data.tokens, wanted);
				for (const token of body.data.tokens) expect(token.resolvedValue).toBe(token.value);
			}),
		);
	}

	return { command, snapshot, read };
}

describe('Simulated Orrery migration (offline)', () => {
	let source: ReturnType<typeof instance>;
	let target: typeof source;

	beforeAll(() => {
		source = instance(sourceService);
		target = instance(targetService);
	});

	it('detects a lost item replaced by an equal-valued duplicate even when counts match', () => {
		const duplicate = [expected.orbit[0], expected.orbit[0]];
		expect(duplicate).toHaveLength(expected.orbit.length);
		expect(() => checkItems(duplicate, expected.orbit)).toThrow(
			expect.objectContaining({ name: 'AssertionError' }),
		);
	});

	it('preserves the tree on replay and keeps reads in flight through cutover and rollback', async () => {
		const seed = await source.command('violet-import-tree', { files });
		expect(seed.status).toBe(200);
		await source.read();
		expect(await target.snapshot('violet-export-record')).toEqual([]);

		const original = await source.snapshot('violet-export-record');
		const tree = await source.snapshot('violet-export-tree');
		expect(tree.map((file) => file.node).sort()).toEqual(['night', 'orbit']);
		const migrate = () => target.command('violet-import-tree', { files: tree });
		const [first] = await Promise.all([migrate(), source.read()]);
		expect(first.status).toBe(200);
		expect(await first.json()).toMatchObject({ success: true });
		await target.read();
		expect(await target.snapshot('violet-export-tree')).toStrictEqual(tree);
		const imported = await target.snapshot('violet-export-record');
		// A duplicated write could still resolve to a single value. Count stored operations by identity too.
		for (const records of [original, imported]) {
			expect(records.map((file) => file.node).sort()).toEqual(['night', 'orbit']);
			for (const file of records) {
				const { operations } = JSON.parse(file.content) as {
					operations: Array<{ tokenId: string; value: string }>;
				};
				checkItems(
					operations.map(({ tokenId, value }) => ({ id: tokenId, value })),
					file.node === 'orbit' ? expected.orbit : [expected.night[0]],
				);
			}
		}

		// Tree import is create-only. A safe replay refuses the existing nodes without appending operations.
		const [repeat] = await Promise.all([migrate(), source.read(), target.read()]);
		// The service and OpenAPI disagree on the exact status for an existing ID.
		expect(repeat.ok).toBe(false);
		expect(await repeat.json()).toMatchObject({
			success: false,
			error: { code: 'NODE_ALREADY_EXISTS' },
		});
		expect(await target.snapshot('violet-export-record')).toStrictEqual(imported);

		// Dispatch the next pair of GETs before draining the previous pair at each handover.
		let active = source;
		for (const incoming of [target, source]) {
			const inFlight = active.read();
			active = incoming;
			await Promise.all([inFlight, active.read()]);
			await active.read();
		}
		expect(await source.snapshot('violet-export-record')).toStrictEqual(original);
		expect(await target.snapshot('violet-export-record')).toStrictEqual(imported);
	});
});
