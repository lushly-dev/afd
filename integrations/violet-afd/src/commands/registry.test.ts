import { createMemoryDatabase } from '@lushly-dev/violet-core';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
	CommandRegistry,
	LEGACY_COMMAND_NAMES,
	LEGACY_NAMES_REMOVAL,
	LOCAL_ROOT_SCOPE,
	VIOLET_EXPOSE,
	VIOLET_HOST_EXPOSE,
	canonicalCommandName,
	defineVioletCommand,
	initializeCore,
	registry,
	toJsonSchema,
} from '../index.js';

describe('CommandRegistry mutation metadata', () => {
	it('declares explicit boolean mutation metadata on every registered command', () => {
		initializeCore();
		const listed = registry.list();
		expect(listed.length).toBeGreaterThan(0);

		for (const meta of listed) {
			expect(typeof meta.mutation, `${meta.name} in registry.list()`).toBe('boolean');
			const def = registry.get(meta.name);
			expect(def?.mutation, `${meta.name} in registry.get()`).toBe(meta.mutation);
		}

		for (const mutating of [
			'violet-analyze-snapshot',
			'violet-constraint-set',
			'violet-import-json',
			'violet-import-tree',
			'violet-node-create',
			'violet-node-delete',
			'violet-node-update',
			'violet-specimen-set',
			'violet-token-add',
			'violet-token-copy',
			'violet-token-override',
			'violet-token-remove',
			'violet-token-reset',
			'violet-token-subtract',
			'violet-webhook-delete',
			'violet-webhook-register',
			'violet-webhook-test',
			'violet-webhook-update',
		]) {
			expect(registry.get(mutating)?.mutation, mutating).toBe(true);
		}

		for (const readOnly of [
			'violet-analyze-health',
			'violet-analyze-violations',
			'violet-key-seed',
			'violet-change-impact',
			'violet-node-export',
			'violet-export-tree',
			'violet-export-record',
			'violet-import-validate',
			'violet-node-list',
			'violet-token-resolve',
		]) {
			expect(registry.get(readOnly)?.mutation, readOnly).toBe(false);
		}
	});

	it('enforces command resource scopes in registry.execute so read-only bound keys cannot mutate', async () => {
		const { createMemoryDatabase } = await import('@lushly-dev/violet-core/engine');
		initializeCore();
		const db = createMemoryDatabase();
		const rootCtx = { db, actor: 'root', scope: { key: 'root', node: null, scopes: ['*'] } };
		await registry.execute('violet-node-create', { id: 'client-a', name: 'Client A' }, rootCtx);
		await registry.execute(
			'violet-node-create',
			{ id: 'client-a-web', name: 'Client A Web', parentId: 'client-a' },
			rootCtx,
		);

		const readOnlyCtx = {
			db,
			actor: 'key-a-read',
			scope: { key: 'key-a-read', node: 'client-a', scopes: ['read'] },
		};
		for (const [command, input] of [
			['violet-node-delete', { id: 'client-a-web' }],
			['violet-node-create', { id: 'client-a-ro', name: 'RO' }],
			['violet-token-add', { nodeId: 'client-a', tokenId: 'color.ro', value: '#000000' }],
		] as const) {
			const res = await registry.execute(command, input, readOnlyCtx);
			expect({ command, success: res.success, code: res.error?.code }).toEqual({
				command,
				success: false,
				code: 'INSUFFICIENT_SCOPE',
			});
		}
		expect((await db.getNode('client-a-web'))?.deletedAt).toBeNull();
	});

	it('keeps a getter-defined store and a clock method on a bound call (#4459)', async () => {
		const { createMemoryDatabase } = await import('@lushly-dev/violet-core/engine');
		initializeCore();
		const db = createMemoryDatabase();
		const rootCtx = { db, actor: 'root', scope: { key: 'root', node: null, scopes: ['*'] } };
		await registry.execute('violet-node-create', { id: 'client-a', name: 'Client A' }, rootCtx);

		// A host whose context keeps the store and clock behind a class's private fields: a spread
		// copies neither the getter nor the method, and a method called on a copy loses its fields.
		class HostContext {
			readonly #db = db;
			readonly #at = Date.parse('2030-01-02T03:04:05.000Z');
			readonly actor = 'key-a';
			readonly scope = { key: 'key-a', node: 'client-a', scopes: ['read', 'write'] };
			get db() {
				return this.#db;
			}
			now() {
				return this.#at;
			}
		}
		const host = new HostContext();

		const read = await registry.execute('violet-node-get', { id: 'client-a' }, host);
		expect(read.success, JSON.stringify(read.error)).toBe(true);

		const added = await registry.execute(
			'violet-token-add',
			{ nodeId: 'client-a', tokenId: 'color.host', value: '#123456' },
			host,
		);
		expect(added.success, JSON.stringify(added.error)).toBe(true);
		const { events } = await db.queryAuditEvents({ limit: 1, offset: 0 });
		expect(events[0]?.timestamp).toBe('2030-01-02T03:04:05.000Z');
	});
});

describe('command names (#1781)', () => {
	it('names every command violet-<domain>-<action> and declares where it is exposed', () => {
		initializeCore();
		for (const meta of registry.list()) {
			expect(meta.name, meta.name).toMatch(/^violet-[a-z]+(-[a-z]+)+$/);
			expect(meta.expose, meta.name).toEqual(
				['violet-system-doctor', 'violet-system-validate'].includes(meta.name)
					? VIOLET_HOST_EXPOSE
					: VIOLET_EXPOSE,
			);
		}
	});

	it('maps every old name to a registered command, and lists only the new names', () => {
		initializeCore();
		const listed = new Set(registry.list().map((meta) => meta.name));
		for (const [old, current] of Object.entries(LEGACY_COMMAND_NAMES)) {
			expect(listed.has(current), `${old} -> ${current}`).toBe(true);
			expect(listed.has(old), old).toBe(false);
			expect(registry.get(old)?.name, old).toBe(current);
			expect(canonicalCommandName(old)).toBe(current);
		}
		expect(canonicalCommandName('violet-node-create')).toBe('violet-node-create');
		expect(canonicalCommandName('no.such.command')).toBe('no.such.command');
	});

	it('runs an old name as the new command and warns that it was renamed', async () => {
		initializeCore();
		const context = { db: createMemoryDatabase(), scope: LOCAL_ROOT_SCOPE };
		const viaOld = await registry.execute('node.create', { id: 'a', name: 'A' }, context);
		expect(viaOld.success).toBe(true);
		expect(viaOld.warnings).toContainEqual(
			expect.objectContaining({
				code: 'COMMAND_RENAMED',
				message: expect.stringContaining("'violet-node-create'"),
			}),
		);
		expect(viaOld.warnings?.at(-1)?.message).toContain(LEGACY_NAMES_REMOVAL);

		const viaNew = await registry.execute('violet-node-get', { id: 'a' }, context);
		expect(viaNew.success).toBe(true);
		expect(viaNew.warnings?.some((w) => w.code === 'COMMAND_RENAMED') ?? false).toBe(false);
	});

	it('refuses to register a command under an old name', () => {
		const fresh = new CommandRegistry();
		const def = registry.get('violet-node-get');
		expect(def).toBeDefined();
		expect(() => fresh.register({ ...def!, name: 'node.get' })).toThrow(/violet-node-get/);
	});
});

describe('defineVioletCommand and register (#1781)', () => {
	const ok = async () => ({ success: true as const, data: { ok: true } });

	it('advertises the Violet input schema for every registered command', () => {
		initializeCore();
		for (const { name } of registry.list()) {
			const def = registry.get(name);
			expect(def?.jsonSchema, name).toEqual(toJsonSchema(def!.inputSchema));
			expect(registry.getInputJsonSchema(name), name).toEqual(def?.jsonSchema);
		}
	});

	it('hands out a copy of the advertised schema', () => {
		initializeCore();
		const first = registry.getInputJsonSchema('violet-node-create') as Record<string, unknown>;
		first.description = 'changed by a caller';
		expect(registry.getInputJsonSchema('violet-node-create')).not.toHaveProperty(
			'description',
			'changed by a caller',
		);
	});

	it('keeps the Violet fields, maps examples to { title, input } and offers no AFD conversion', () => {
		const def = defineVioletCommand({
			name: 'violet-demo-thing',
			description: 'Demo',
			category: 'system',
			mutation: false,
			expose: VIOLET_EXPOSE,
			access: 'root',
			nodeScope: { mode: 'deny-bound' },
			deprecated: { replacement: 'violet-demo-other', removal: '0.5.0' },
			inputSchema: z.object({ id: z.string() }),
			outputSchema: z.object({ ok: z.boolean() }),
			handler: ok,
			examples: [{ description: 'Run it', input: { id: 'a' } }],
		} as never);
		expect(def.examples).toEqual([{ title: 'Run it', input: { id: 'a' } }]);
		expect(def).toMatchObject({
			access: 'root',
			nodeScope: { mode: 'deny-bound' },
			expose: VIOLET_EXPOSE,
		});
		expect(def.deprecated?.replacement).toBe('violet-demo-other');
		expect(def).not.toHaveProperty('toCommandDefinition');
	});

	it('registers plain options without the defineCommand checks, as before', () => {
		const fresh = new CommandRegistry();
		fresh.register({
			name: 'demo.union',
			description: 'Union input',
			category: 'system',
			expose: VIOLET_EXPOSE,
			inputSchema: z.union([z.object({ a: z.string() }), z.object({ b: z.boolean() })]),
			outputSchema: z.object({ at: z.date() }),
			handler: ok,
			examples: [{ description: 'Refused by the schema', input: { a: 1 } }],
		} as never);
		const def = fresh.get('demo.union');
		expect(def?.jsonSchema).toEqual(toJsonSchema(def!.inputSchema));
		expect(def?.examples).toEqual([{ title: 'Refused by the schema', input: { a: 1 } }]);
	});

	it('reads exposure from expose, through old names, with the AFD defaults for a missing flag', () => {
		initializeCore();
		expect(registry.isExposed('violet-node-create', 'mcp')).toBe(true);
		expect(registry.isExposed('violet-system-doctor', 'mcp')).toBe(false);
		expect(registry.isExposed('doctor', 'mcp')).toBe(false);
		expect(registry.isExposed('node.create', 'mcp')).toBe(true);
		expect(registry.isExposed('violet-nothing-here', 'mcp')).toBe(false);
		const fresh = new CommandRegistry();
		fresh.register({
			name: 'violet-demo-quiet',
			description: 'No mcp flag',
			category: 'system',
			expose: { cli: true },
			inputSchema: z.object({}),
			outputSchema: z.object({ ok: z.boolean() }),
			handler: ok,
		} as never);
		expect(fresh.isExposed('violet-demo-quiet', 'mcp')).toBe(false);
		expect(fresh.isExposed('violet-demo-quiet', 'palette')).toBe(true);
	});

	it('refuses non-root keys holding both changes:approve and a write scope across every command (#3633)', async () => {
		initializeCore();
		const db = createMemoryDatabase();
		const rootCtx = { db, scope: LOCAL_ROOT_SCOPE, actor: 'root' };
		await registry.execute(
			'violet-node-create',
			{ id: 'base', name: 'Base', type: 'root' },
			rootCtx,
		);
		await registry.execute(
			'violet-token-add',
			{ nodeId: 'base', tokenId: 'color.brand', value: '#111111' },
			rootCtx,
		);
		const created = await registry.execute(
			'violet-proposal-create',
			{
				node: 'base',
				reason: 'Test separation',
				changes: [{ type: 'override', tokenId: 'color.brand', value: '#222222' }],
			},
			{ db, scope: { key: 'author', node: null, scopes: ['read', 'write'] }, actor: 'author' },
		);
		expect(created.success).toBe(true);
		const propId = (created.data as { id: string }).id;

		const dualScope = {
			key: 'bad-dual',
			node: null,
			scopes: ['read', 'tokens:write', 'changes:approve'],
		};
		const declineRes = await registry.execute(
			'violet-proposal-decline',
			{ id: propId, reason: 'No' },
			{ db, scope: dualScope, actor: 'bad-dual' },
		);
		expect(declineRes.success).toBe(false);
		expect(declineRes.error?.code).toBe('FORBIDDEN');
	});
});
