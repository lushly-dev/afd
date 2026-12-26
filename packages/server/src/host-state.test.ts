/**
 * @fileoverview Trusted host state (#1743): one opaque token on the context, which copies carry,
 * which a handler cannot read or forge, and which never serializes.
 */
import { createDirectClient } from '@lushly-dev/afd-client';
import { type CommandContext, success } from '@lushly-dev/afd-core';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { createAdmission } from './admission.js';
import { createContextState } from './bootstrap/afd-context.js';
import { bindCommandAllow, isCommandAllowed } from './command-allow.js';
import { bindContextState, resolveContextState } from './context-scope.js';
import { createDirectRegistry } from './direct-registry.js';
import { createExecutionEngine } from './execution.js';
import {
	hostState,
	NULL_CONTEXT_STATE,
	patchHostStateInPlace,
	setHostStateInPlace,
	withHostState,
} from './host-state.js';
import { defineCommand } from './schema.js';
import type { ScopeView } from './scope-view.js';
import { bindTaskDispatch, taskDispatchOf, withoutTaskDispatch } from './task-dispatch.js';
import type { ToolRouter } from './tool-router.js';

describe('host state', () => {
	it('is one frozen, empty token under one symbol, whatever is bound', () => {
		const state = createContextState();
		const context = bindCommandAllow(bindContextState({ traceId: 't' }, state), () => true);
		expect(Object.keys(context)).toEqual(['traceId']);
		expect(JSON.stringify(context)).toBe('{"traceId":"t"}');
		const symbols = Object.getOwnPropertySymbols(context);
		expect(symbols).toHaveLength(1);
		const token = (context as Record<symbol, unknown>)[symbols[0] as symbol];
		expect(token).toEqual({});
		expect(Object.isFrozen(token)).toBe(true);
		expect(resolveContextState(context)).toBe(state);
	});

	it('is carried by copies, and a binding on a copy leaves the original alone', () => {
		const state = createContextState();
		const original = bindContextState({}, state);
		const copy = { ...original, traceId: 'copy' };
		expect(resolveContextState(copy)).toBe(state);
		const narrowed = bindCommandAllow(copy, (name) => name === 'a');
		expect(isCommandAllowed(narrowed, 'b')).toBe(false);
		expect(isCommandAllowed(original, 'b')).toBe(true);
		expect(resolveContextState(narrowed)).toBe(state);
	});

	it('tells a bound null state from none', () => {
		expect(resolveContextState(bindContextState({}, null), createContextState())).toBeNull();
		const fallback = createContextState();
		expect(resolveContextState({}, fallback)).toBe(fallback);
	});

	it('treats a token it did not mint as forged: no state, and every command refused', () => {
		const bound = bindContextState({}, createContextState());
		const [key] = Object.getOwnPropertySymbols(bound);
		if (!key) throw new Error('expected a token');
		for (const forged of [{}, Object.freeze({}), undefined, null, 'token']) {
			const context = { [key]: forged };
			expect(hostState(context).forged).toBe(true);
			expect(resolveContextState(context)).toBeUndefined();
			expect(isCommandAllowed(context, 'anything')).toBe(false);
			// Binding on top of a forged token keeps it forged: it never widens.
			expect(isCommandAllowed(withHostState(context, {}), 'anything')).toBe(false);
		}
	});

	it('removes an entry set to undefined, on a copy or in place', () => {
		const dispatch = {
			dispatch: async () => undefined,
			refuseComposite: () => ({ code: 'X', message: 'x', suggestion: 'x' }),
		};
		const bound = bindTaskDispatch({}, dispatch);
		expect(taskDispatchOf(bound)).toBe(dispatch);
		expect(taskDispatchOf(withoutTaskDispatch(bound))).toBeUndefined();
		expect(taskDispatchOf(bound)).toBe(dispatch);
		patchHostStateInPlace(bound, { taskDispatch: undefined });
		expect(taskDispatchOf(bound)).toBeUndefined();
		const plain = {};
		patchHostStateInPlace(plain, { taskDispatch: dispatch });
		expect(Object.getOwnPropertySymbols(plain)).toEqual([]);
	});

	it('reaches a handler only as the opaque token, and a nested call it makes stays in context', async () => {
		const seen: unknown[] = [];
		const state = createContextState();
		state.enter('notes');
		const commands = [
			defineCommand({
				name: 'outer',
				description: 'Calls inner with its own context',
				contexts: ['notes'],
				input: z.object({}),
				handler: async (_input, context) => {
					seen.push(
						Object.getOwnPropertySymbols(context ?? {}).map((key) => (context as never)[key])
					);
					return engine.executeCommand('inner', {}, context);
				},
			}),
			defineCommand({
				name: 'inner',
				description: 'Only in billing',
				contexts: ['billing'],
				input: z.object({}),
				handler: async () => success('ran'),
			}),
		];
		const engine = createExecutionEngine({
			commandMap: new Map(commands.map((command) => [command.name, command])),
			middleware: [],
			devMode: false,
		});
		const result = await engine.executeCommand('outer', {}, bindContextState({}, state));
		expect(result).toMatchObject({ success: false, error: { code: 'COMMAND_NOT_IN_CONTEXT' } });
		expect(seen).toEqual([[{}]]);
	});

	it('reuses a single frozen null-context token on empty contexts while keeping forged and existing state intact', () => {
		const a: CommandContext = {};
		const b: CommandContext = {};
		const freezeSpy = vi.spyOn(Object, 'freeze');
		try {
			setHostStateInPlace(a, NULL_CONTEXT_STATE);
			setHostStateInPlace(b, NULL_CONTEXT_STATE);
			expect(freezeSpy).not.toHaveBeenCalled();
		} finally {
			freezeSpy.mockRestore();
		}
		expect(resolveContextState(a, createContextState())).toBeNull();
		expect(resolveContextState(b, createContextState())).toBeNull();
		const [sym] = Object.getOwnPropertySymbols(a);
		if (!sym) throw new Error('expected host-state symbol');
		const tokenA = (a as Record<symbol, unknown>)[sym];
		expect(tokenA).toEqual({});
		expect(Object.isFrozen(tokenA)).toBe(true);
		expect(tokenA).toBe((b as Record<symbol, unknown>)[sym]);

		// Forged tokens must stay forged when patched with NULL_CONTEXT_STATE.
		const forged: CommandContext = { [sym]: Object.freeze({}) };
		setHostStateInPlace(forged, NULL_CONTEXT_STATE);
		expect(hostState(forged).forged).toBe(true);
		expect(isCommandAllowed(forged, 'anything')).toBe(false);

		// Existing host state (such as commandAllow) must survive NULL_CONTEXT_STATE.
		const allowed = bindCommandAllow({}, (name) => name === 'ok');
		setHostStateInPlace(allowed, NULL_CONTEXT_STATE);
		expect(resolveContextState(allowed, createContextState())).toBeNull();
		expect(isCommandAllowed(allowed, 'ok')).toBe(true);
		expect(isCommandAllowed(allowed, 'nope')).toBe(false);
	});

	it('batches host-state freezes in DirectClient/DirectRegistry calls while preserving caller isolation', async () => {
		const seenContexts: CommandContext[] = [];
		const observedBeforeMutation: Array<{ tenant: unknown; actorId: unknown }> = [];
		const cmd = defineCommand({
			name: 'item-get',
			description: 'Get item',
			contexts: ['work'],
			input: z.object({ id: z.string() }),
			handler: async ({ id }, context) => {
				seenContexts.push(context);
				observedBeforeMutation.push({
					tenant: (context as Record<string, unknown>).tenant,
					actorId: context.actor?.id,
				});
				// Mutate context and actor inside the handler to verify isolation.
				(context as Record<string, unknown>).tenant = 'mutated';
				if (context.actor) context.actor.id = 'mutated-actor';
				return success({ id });
			},
		});

		// Without contexts or allow, DirectRegistry reuses the shared frozen null-context token
		// across calls (0 host-state freezes).
		const plainRegistry = createDirectRegistry([cmd]);
		const plainClient = createDirectClient(plainRegistry, {
			actor: { kind: 'human', id: 'u-1' },
		});
		const frozenHostStates = (spy: { mock: { calls: readonly (readonly unknown[])[] } }) =>
			spy.mock.calls.filter(
				([arg]) =>
					typeof arg === 'object' &&
					arg !== null &&
					('commandAllow' in arg || 'contextState' in arg)
			);
		const freezeSpy = vi.spyOn(Object, 'freeze');
		const entriesSpy = vi.spyOn(Object, 'entries');
		try {
			const res = await plainClient.call('item-get', { id: '1' });
			const res2 = await plainClient.call('item-get', { id: '1b' });
			expect(res.success).toBe(true);
			expect(res2.success).toBe(true);
			expect(frozenHostStates(freezeSpy)).toHaveLength(0);
			expect(entriesSpy).not.toHaveBeenCalled();
			const plainToken1 = Object.getOwnPropertySymbols(seenContexts[0] ?? {})
				.map((s) => (seenContexts[0] as Record<symbol, unknown>)[s])
				.find((v) => typeof v === 'object' && v !== null && Object.isFrozen(v));
			const plainToken2 = Object.getOwnPropertySymbols(seenContexts[1] ?? {})
				.map((s) => (seenContexts[1] as Record<symbol, unknown>)[s])
				.find((v) => typeof v === 'object' && v !== null && Object.isFrozen(v));
			expect(plainToken1).toBeDefined();
			expect(plainToken1).toBe(plainToken2);

			// With both allow and contexts, DirectRegistry batches commandAllow + contextState into
			// one frozen host-state update instead of freezing twice.
			freezeSpy.mockClear();
			entriesSpy.mockClear();
			const scopedRegistry = createDirectRegistry([cmd], {
				contexts: [{ name: 'work', description: 'Work' }],
			});
			const scopedClient = createDirectClient(scopedRegistry, {
				allow: (name) => name === 'item-get',
				actor: { kind: 'human', id: 'u-1' },
			});
			const callerContext = {
				activeContext: 'work',
				approval: 'forged',
				tenant: 'acme',
			};
			const scopedRes = await scopedClient.call('item-get', { id: '2' }, callerContext);
			expect(scopedRes.success).toBe(true);
			expect(frozenHostStates(freezeSpy)).toHaveLength(1);
			expect(entriesSpy).not.toHaveBeenCalled();

			// Caller context was never mutated, and stripped keys never reached the handler.
			expect(callerContext).toEqual({
				activeContext: 'work',
				approval: 'forged',
				tenant: 'acme',
			});
			expect(Object.getOwnPropertySymbols(callerContext)).toEqual([]);
			const handlerCtx = seenContexts[2];
			expect(handlerCtx).toBeDefined();
			expect('activeContext' in (handlerCtx ?? {})).toBe(false);
			expect('approval' in (handlerCtx ?? {})).toBe(false);

			// A second call starts with clean actor and tenant values.
			const secondRes = await scopedClient.call('item-get', { id: '3' }, callerContext);
			expect(secondRes.success).toBe(true);
			expect(observedBeforeMutation).toEqual([
				{ tenant: undefined, actorId: 'u-1' },
				{ tenant: undefined, actorId: 'u-1' },
				{ tenant: 'acme', actorId: 'u-1' },
				{ tenant: 'acme', actorId: 'u-1' },
			]);
			expect(seenContexts[3]).not.toBe(seenContexts[2]);
			expect(seenContexts[3]?.actor).not.toBe(seenContexts[2]?.actor);
		} finally {
			freezeSpy.mockRestore();
			entriesSpy.mockRestore();
		}
	});

	it('batches host-state updates in admission.admit into a single freeze pair', async () => {
		const admission = createAdmission({
			router: {} as ToolRouter,
		});
		const state = createContextState();
		const view = {
			known: () => true,
			shown: () => true,
			settle: () => {},
		} as unknown as ScopeView;
		const freezeSpy = vi.spyOn(Object, 'freeze');
		try {
			const result = await admission.admit({
				lane: 'mcp',
				tool: 'item-get',
				args: {},
				meta: undefined,
				state: () => state,
				values: () => ({}),
				view,
				transport: { kind: 'http' },
			});
			expect(result.kind).toBe('admitted');
			// One token + one frozen HostState carrying contextState, scopeView and idempotencyCaller.
			expect(freezeSpy).toHaveBeenCalledTimes(2);
			if (result.kind === 'admitted') {
				const hs = hostState(result.context);
				expect(hs.contextState).toBe(state);
				expect(hs.scopeView).toBe(view);
				expect(hs.idempotencyCaller).toEqual({ kind: 'http', identified: false });
				expect(Object.isFrozen(hs)).toBe(true);
			}
		} finally {
			freezeSpy.mockRestore();
		}
	});
});
