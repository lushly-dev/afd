import { DISCOVERY_LIMITS } from '@lushly-dev/loam-kernel/mounted';
import { describe, expect, it } from 'vitest';
import { type ParsedMessage, parseMessage } from './message.js';
import type { RelayRefusal } from './refusals.js';

const WORKSPACE = 'acme';
const parse = (value: unknown) =>
	parseMessage(typeof value === 'string' ? value : JSON.stringify(value), {
		depth: DISCOVERY_LIMITS.depth,
		workspace: WORKSPACE,
	});
const codeOf = (value: unknown) => (parse(value) as RelayRefusal).code;
const call = (params: Record<string, unknown>, id: unknown = 1) => ({
	jsonrpc: '2.0',
	id,
	method: 'tools/call',
	params,
});
const SCOPE_A = { workspace: WORKSPACE, project: 'prj_atlas0000' };
const SCOPE_B = { workspace: WORKSPACE, project: 'prj_beacon000' };

describe('P6-E5: the parse (8.1 steps 5 to 8)', () => {
	it('P6-E5: one message: a batch is MOUNT_BATCH_REFUSED, anything else not one JSON-RPC object REQUEST_INVALID', () => {
		expect(codeOf([call({ name: 'x' })])).toBe('MOUNT_BATCH_REFUSED');
		expect(codeOf('not json')).toBe('REQUEST_INVALID');
		expect(codeOf({ id: 1, method: 'ping' })).toBe('REQUEST_INVALID');
		expect(codeOf({ jsonrpc: '1.0', id: 1, method: 'ping' })).toBe('REQUEST_INVALID');
		expect(codeOf('"ping"')).toBe('REQUEST_INVALID');
	});

	it('P6-E5: a message nested past `DISCOVERY_LIMITS.depth` is REQUEST_INVALID', () => {
		let deep: unknown = 'x';
		for (let level = 0; level < DISCOVERY_LIMITS.depth + 2; level++) deep = { deep };
		expect(codeOf(call({ name: 'x', arguments: { deep } }))).toBe('REQUEST_INVALID');
	});

	it('P6-E5: six methods accepted; `resources/read`, `tools/list`, `tasks/get`, `logging/setLevel` and a bare JSON-RPC response refused', () => {
		for (const method of [
			'resources/read',
			'tools/list',
			'tasks/get',
			'logging/setLevel',
			'prompts/get',
		])
			expect(codeOf({ jsonrpc: '2.0', id: 1, method })).toBe('MOUNT_METHOD_REFUSED');
		expect(codeOf({ jsonrpc: '2.0', id: 1, result: {} })).toBe('MOUNT_METHOD_REFUSED');
		expect(codeOf({ jsonrpc: '2.0', id: 1, error: { code: 1, message: 'x' } })).toBe(
			'MOUNT_METHOD_REFUSED'
		);
		expect(parse({ jsonrpc: '2.0', id: 1, method: 'ping' })).toMatchObject({
			method: 'ping',
			id: 1,
		});
	});

	it('P6-E5: ids: a request with none or a non-safe-integer one, a notification with one, a cancellation whose `requestId` is neither, each REQUEST_INVALID', () => {
		expect(codeOf({ jsonrpc: '2.0', method: 'ping' })).toBe('REQUEST_INVALID');
		expect(codeOf({ jsonrpc: '2.0', id: null, method: 'ping' })).toBe('REQUEST_INVALID');
		expect(codeOf({ jsonrpc: '2.0', id: 1.5, method: 'ping' })).toBe('REQUEST_INVALID');
		expect(codeOf({ jsonrpc: '2.0', id: 2 ** 60, method: 'ping' })).toBe('REQUEST_INVALID');
		expect(codeOf({ jsonrpc: '2.0', id: {}, method: 'ping' })).toBe('REQUEST_INVALID');
		expect(codeOf({ jsonrpc: '2.0', id: 1, method: 'notifications/initialized' })).toBe(
			'REQUEST_INVALID'
		);
		for (const requestId of [null, 1.5, {}, true])
			expect(
				codeOf({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId } })
			).toBe('REQUEST_INVALID');
		expect(
			parse({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 'r1' } })
		).toMatchObject({ cancelled: 'r1' });
		expect(parse({ jsonrpc: '2.0', id: 'abc', method: 'ping' })).toMatchObject({ id: 'abc' });
	});

	it('P6-E5: the fields read: a non-string `params.name`, non-object `arguments` or `_meta`, a bad `progressToken`, each REQUEST_INVALID', () => {
		expect(codeOf(call({ name: 7 }))).toBe('REQUEST_INVALID');
		expect(codeOf(call({ name: 'x', arguments: [] }))).toBe('REQUEST_INVALID');
		expect(codeOf(call({ name: 'x', _meta: 'x' }))).toBe('REQUEST_INVALID');
		expect(codeOf(call({ name: 'x', _meta: { progressToken: 1.5 } }))).toBe('REQUEST_INVALID');
		expect(codeOf({ jsonrpc: '2.0', id: 1, method: 'ping', params: [] })).toBe('REQUEST_INVALID');
		expect(parse(call({ name: 'x', _meta: { progressToken: 'p' } }))).toMatchObject({
			name: 'x',
			arguments: {},
			progressToken: 'p',
		});
	});

	it('P6-E5: `initialize` needs its version and client; `server/discover` the modern version, each read from where its era puts it', () => {
		expect(codeOf({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })).toBe(
			'REQUEST_INVALID'
		);
		expect(
			parse({
				jsonrpc: '2.0',
				id: 1,
				method: 'initialize',
				params: {
					protocolVersion: '2025-11-25',
					clientInfo: { name: 'loam', version: '1' },
					capabilities: { sampling: {} },
				},
			})
		).toMatchObject({
			initialize: { protocolVersion: '2025-11-25', clientInfo: { name: 'loam', version: '1' } },
		});
		expect(codeOf({ jsonrpc: '2.0', id: 1, method: 'server/discover', params: {} })).toBe(
			'REQUEST_INVALID'
		);
		const modern = parse({
			jsonrpc: '2.0',
			id: 1,
			method: 'server/discover',
			params: {
				_meta: {
					'io.modelcontextprotocol/protocolVersion': '2026-07-28',
					'io.modelcontextprotocol/clientInfo': { name: 'loam', version: '1' },
				},
			},
		}) as ParsedMessage;
		expect(modern.modern).toEqual({
			protocolVersion: '2026-07-28',
			clientInfo: { name: 'loam', version: '1' },
		});
		expect(
			codeOf({
				jsonrpc: '2.0',
				id: 1,
				method: 'ping',
				params: {
					_meta: {
						'io.modelcontextprotocol/clientInfo': {},
						'io.modelcontextprotocol/protocolVersion': '2026-07-28',
					},
				},
			})
		).toBe('REQUEST_INVALID');
	});

	it('P6-E5: scope from `_meta`, and from `arguments.meta` only for `afd-call` and `afd-detail`; `null` is absent', () => {
		expect(parse(call({ name: 'x', _meta: { 'dev.loam/scope': SCOPE_A } }))).toMatchObject({
			scope: SCOPE_A,
		});
		expect(
			parse(call({ name: 'afd-call', arguments: { meta: { 'dev.loam/scope': SCOPE_A } } }))
		).toMatchObject({ scope: SCOPE_A });
		expect(
			parse(call({ name: 'afd-detail', arguments: { meta: { 'dev.loam/scope': SCOPE_A } } }))
		).toMatchObject({ scope: SCOPE_A });
		// A first-class tool's `arguments.meta` is never read as scope, by AFD or by the relay.
		expect(
			(
				parse(
					call({ name: 'notes-get', arguments: { meta: { 'dev.loam/scope': SCOPE_A } } })
				) as ParsedMessage
			).scope
		).toBeUndefined();
		expect(
			(parse(call({ name: 'x', _meta: { 'dev.loam/scope': null } })) as ParsedMessage).scope
		).toBeUndefined();
	});

	it("P6-E5: the two places differing, a scope off `SCOPE_V1`'s shape and another workspace, each REQUEST_INVALID", () => {
		expect(
			codeOf(
				call({
					name: 'afd-call',
					arguments: { meta: { 'dev.loam/scope': SCOPE_B } },
					_meta: { 'dev.loam/scope': SCOPE_A },
				})
			)
		).toBe('REQUEST_INVALID');
		expect(
			parse(
				call({
					name: 'afd-call',
					arguments: { meta: { 'dev.loam/scope': SCOPE_A } },
					_meta: { 'dev.loam/scope': SCOPE_A },
				})
			)
		).toMatchObject({ scope: SCOPE_A });
		for (const scope of [
			{ workspace: WORKSPACE, project: 'x', extra: 1 },
			{ project: 'x' },
			{ workspace: '' },
			'acme',
			{ workspace: 'other' },
		])
			expect(codeOf(call({ name: 'x', _meta: { 'dev.loam/scope': scope } }))).toBe(
				'REQUEST_INVALID'
			);
	});

	it('#5639: refuses a message that says which account or app is calling, on every method and wherever AFD reads it', () => {
		const modern = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' };
		const tasks = {
			'io.modelcontextprotocol/clientCapabilities': {
				extensions: { 'io.modelcontextprotocol/tasks': {} },
			},
		};
		for (const key of ['dev.loam/account', 'dev.loam/callingApp']) {
			const _meta = { ...modern, [key]: { state: 'signed-out' } };
			for (const [method, params] of [
				['tools/call', { name: 'x', _meta }],
				['tools/call', { name: 'x', _meta: { [key]: null } }],
				['tools/call', { name: 'afd-call', arguments: { command: 'x', meta: _meta } }],
				['tools/call', { name: 'afd-detail', arguments: { command: 'x', meta: _meta } }],
				['server/discover', { _meta }],
				['ping', { _meta }],
				['resources/read', { uri: 'ui://notes/board', _meta }],
				['resources/list', { _meta }],
				['subscriptions/listen', { notifications: { resourceSubscriptions: ['a://b'] }, _meta }],
				['tasks/get', { taskId: 't1', _meta: { ..._meta, ...tasks } }],
			] as const) {
				const read = (body: unknown) =>
					parseMessage(JSON.stringify(body), {
						depth: DISCOVERY_LIMITS.depth,
						workspace: WORKSPACE,
						views: true,
						tasks: true,
					});
				const body = { jsonrpc: '2.0', id: 1, method, params };
				expect(read(body), `${method} ${key}`).toMatchObject({ code: 'REQUEST_INVALID' });
				// The key alone is why: the same message without it is read.
				const without = JSON.parse(JSON.stringify(body), (name, value) =>
					name === key ? undefined : value
				);
				expect(read(without), `${method} without ${key}`).not.toHaveProperty('code');
			}
			// A command's own argument of that name is its data.
			expect(codeOf(call({ name: 'x', arguments: { [key]: 1 } }))).toBeUndefined();
		}
	});

	it('#3836: reads dev.loam/caller from _meta and afd-call arguments.meta, and refuses malformed or conflicting callers', () => {
		expect(parse(call({ name: 'x', _meta: { 'dev.loam/caller': 'notes' } }))).toMatchObject({
			caller: 'notes',
		});
		expect(
			parse(
				call({
					name: 'afd-call',
					arguments: { command: 'x', meta: { 'dev.loam/caller': 'notes' } },
				})
			)
		).toMatchObject({ caller: 'notes' });
		expect(
			parse(
				call({
					name: 'afd-call',
					arguments: { command: 'x', meta: { 'dev.loam/caller': 'notes' } },
					_meta: { 'dev.loam/caller': 'notes' },
				})
			)
		).toMatchObject({ caller: 'notes' });
		expect(
			codeOf(
				call({
					name: 'afd-call',
					arguments: { command: 'x', meta: { 'dev.loam/caller': 'notes' } },
					_meta: { 'dev.loam/caller': 'tasks' },
				})
			)
		).toBe('REQUEST_INVALID');
		for (const bad of ['', 'Notes', '../x', 'a-b', 42, {}]) {
			expect(codeOf(call({ name: 'x', _meta: { 'dev.loam/caller': bad } }))).toBe(
				'REQUEST_INVALID'
			);
		}
	});

	it('#3571, #4859: `resources/list`, `resources/templates/list` and `resources/read` accepted only for an instance with views, and a read of a `ui://` one or of an image', () => {
		const views = (method: string, params?: unknown) =>
			parseMessage(JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), {
				depth: DISCOVERY_LIMITS.depth,
				workspace: WORKSPACE,
				views: true,
			});
		expect(views('resources/list', { cursor: 'x' })).toEqual({ method: 'resources/list', id: 1 });
		expect(views('resources/read', { uri: 'ui://a/b' })).toMatchObject({ uri: 'ui://a/b' });
		for (const uri of [undefined, 7, 'ui://', 'ui://a b', 'ui://a\r\nx: y', 'UI://a\r\nx: y'])
			expect((views('resources/read', { uri }) as RelayRefusal).code).toBe('REQUEST_INVALID');
		// Any other scheme is an image's read, marked for `decideMessage` to refuse, its URI not kept (#4859).
		for (const uri of ['file:///etc/passwd', 'canvas://images/a', 'x\r\ny: z']) {
			const parsed = views('resources/read', { uri });
			expect(parsed).toEqual({ method: 'resources/read', id: 1, asset: true });
		}
		expect(views('resources/templates/list', { cursor: 'x' })).toEqual({
			method: 'resources/templates/list',
			id: 1,
		});
		for (const method of ['resources/list', 'resources/templates/list'])
			expect(codeOf({ jsonrpc: '2.0', id: 1, method })).toBe('MOUNT_METHOD_REFUSED');
	});

	it("#3571: an approval is read from a call's `_meta` alone, and is a handle of the relay's shape or REQUEST_INVALID", () => {
		const handle = 'h'.repeat(43);
		const key = 'dev.afd/approval';
		expect(parse(call({ name: 'x', _meta: { [key]: handle } }))).toMatchObject({
			approval: handle,
		});
		for (const bad of ['afdap1.a.b', '', null, { token: handle }, `${handle}h`])
			expect(codeOf(call({ name: 'x', _meta: { [key]: bad } }))).toBe('REQUEST_INVALID');
		expect(
			parse({ jsonrpc: '2.0', id: 1, method: 'ping', params: { _meta: { [key]: handle } } })
		).not.toHaveProperty('approval');
	});

	it('#3571: an approval key anywhere in the arguments is REQUEST_INVALID, in the parts the rebuild drops too', () => {
		const held = { 'dev.afd/approval': 'h'.repeat(43) };
		for (const args of [
			{ command: 'x', meta: held },
			{ command: 'x', input: { deep: [held] } },
			held,
		])
			expect(codeOf(call({ name: 'afd-call', arguments: args }))).toBe('REQUEST_INVALID');
	});

	it('#5068 Step 2b: `subscriptions/listen` requires `views = true` and MCP 2026-07-28, strips `skill://` and deduplicates, and refuses legacy `resources/subscribe`', () => {
		const listen = (params: Record<string, unknown>, views = true) =>
			parseMessage(
				JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'subscriptions/listen', params }),
				{ depth: DISCOVERY_LIMITS.depth, workspace: WORKSPACE, views }
			);
		const modernMeta = {
			'io.modelcontextprotocol/protocolVersion': '2026-07-28',
			'io.modelcontextprotocol/clientInfo': { name: 'loam', version: '1' },
		};
		// Refused when `views = false` and legacy `resources/subscribe` / `resources/unsubscribe` refused even with `views = true`.
		expect(
			(
				listen(
					{ notifications: { resourceSubscriptions: ['doc://a/1'] }, _meta: modernMeta },
					false
				) as RelayRefusal
			).code
		).toBe('MOUNT_METHOD_REFUSED');
		for (const method of ['resources/subscribe', 'resources/unsubscribe']) {
			expect(
				(
					parseMessage(
						JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: { uri: 'doc://a/1' } }),
						{
							depth: DISCOVERY_LIMITS.depth,
							workspace: WORKSPACE,
							views: true,
						}
					) as RelayRefusal
				).code
			).toBe('MOUNT_METHOD_REFUSED');
		}
		// Valid request: deduplicates preserving order, strips case-insensitive skill://, reads scope.
		expect(
			listen({
				notifications: {
					resourceSubscriptions: [
						'doc://a/1',
						'SKILL://notes/SKILL.md',
						'doc://a/2',
						'doc://a/1',
						'skill://other/x',
					],
				},
				_meta: { ...modernMeta, 'dev.loam/scope': SCOPE_A },
			})
		).toMatchObject({
			method: 'subscriptions/listen',
			id: 7,
			subscriptions: ['doc://a/1', 'doc://a/2'],
			scope: SCOPE_A,
		});
		// Requires MCP 2026-07-28, non-empty bounded valid URI array, at least one non-skill URI, and no caller.
		expect(
			(listen({ notifications: { resourceSubscriptions: ['doc://a/1'] } }) as RelayRefusal).code
		).toBe('REQUEST_INVALID');
		expect(
			(
				listen({
					notifications: { resourceSubscriptions: [] },
					_meta: modernMeta,
				}) as RelayRefusal
			).code
		).toBe('REQUEST_INVALID');
		expect(
			(
				listen({
					notifications: { resourceSubscriptions: ['skill://a/1', 'SKILL://b/2'] },
					_meta: modernMeta,
				}) as RelayRefusal
			).code
		).toBe('REQUEST_INVALID');
		expect(
			(
				listen({
					notifications: { resourceSubscriptions: Array.from({ length: 17 }, () => 'doc://a/1') },
					_meta: modernMeta,
				}) as RelayRefusal
			).code
		).toBe('REQUEST_INVALID');
		for (const badUri of [
			'',
			'relative/path',
			'doc://a b',
			'doc://a\nb',
			'doc://' + 'x'.repeat(1024),
		]) {
			expect(
				(
					listen({
						notifications: { resourceSubscriptions: [badUri] },
						_meta: modernMeta,
					}) as RelayRefusal
				).code
			).toBe('REQUEST_INVALID');
		}
		expect(
			(
				listen({
					notifications: { resourceSubscriptions: ['doc://a/1'] },
					_meta: { ...modernMeta, 'dev.loam/caller': 'notes' },
				}) as RelayRefusal
			).code
		).toBe('REQUEST_INVALID');
	});
});
