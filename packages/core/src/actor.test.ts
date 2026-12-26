import { describe, expect, it, vi } from 'vitest';
import { ACTOR_KINDS, isActor, isActorKind, withContextDefaults } from './actor.js';
import { fixedClock, seededRandom, systemClock, systemRandom } from './clock.js';
import { createCommandRegistry } from './commands.js';
import { success } from './result.js';

describe('actor kinds', () => {
	it('lists the five kinds', () => {
		expect(ACTOR_KINDS).toEqual(['human', 'agent', 'service', 'script', 'test']);
	});

	it('recognizes actors and kinds', () => {
		expect(isActorKind('agent')).toBe(true);
		expect(isActorKind('robot')).toBe(false);
		expect(isActor({ kind: 'agent', id: 'a1', label: 'Claude', onBehalfOf: 'u1' })).toBe(true);
		expect(isActor({ kind: 'human' })).toBe(true);
		expect(isActor({ kind: 'robot' })).toBe(false);
		expect(isActor({ kind: 'human', id: 7 })).toBe(false);
		expect(isActor(['human'])).toBe(false);
		expect(isActor(null)).toBe(false);
	});
});

describe('withContextDefaults', () => {
	it('fills the real clock and random source, and no actor', () => {
		const context = withContextDefaults({ traceId: 't' });
		expect(context).toEqual({ traceId: 't', clock: systemClock, random: systemRandom });
		expect('actor' in context).toBe(false);
	});

	it('uses the given defaults where the context has none', () => {
		const clock = fixedClock(1);
		const random = seededRandom('s');
		const context = withContextDefaults({}, { clock, random, actor: { kind: 'agent' } });
		expect(context.clock).toBe(clock);
		expect(context.random).toBe(random);
		expect(context.actor).toEqual({ kind: 'agent' });
	});

	it('keeps values the context already has, and does not modify it', () => {
		const clock = fixedClock(1);
		const random = seededRandom('caller');
		const original = { clock, random, actor: { kind: 'test' as const } };
		const context = withContextDefaults(original, {
			clock: fixedClock(2),
			random: seededRandom('default'),
			actor: { kind: 'agent' },
		});
		expect(context).toEqual(original);
		expect(context).not.toBe(original);
	});

	it('copies an actor whose fields are getters, reading each once', () => {
		let reads = 0;
		class Session {
			readonly kind = 'human' as const;
			readonly tenant = 'acme';
			get id() {
				reads += 1;
				return 'user-1';
			}
			get label() {
				return 'Ada';
			}
		}
		const actor = new Session();
		const context = withContextDefaults({ actor });
		expect(context.actor).toEqual({ kind: 'human', tenant: 'acme', id: 'user-1', label: 'Ada' });
		expect(context.actor).not.toBe(actor);
		expect(reads).toBe(1);
		expect('onBehalfOf' in (context.actor ?? {})).toBe(false);
	});

	it('copies actor fields directly without allocating Object.entries, keeping symbols and extras', () => {
		const sym = Symbol('actor-tag');
		const actor = {
			kind: 'human' as const,
			id: 'u-1',
			label: undefined,
			tenant: 'acme',
			[sym]: 'kept',
		};
		const entriesSpy = vi.spyOn(Object, 'entries');
		try {
			const context = withContextDefaults({ actor });
			expect(entriesSpy).not.toHaveBeenCalled();
			expect(context.actor).toEqual({ kind: 'human', id: 'u-1', tenant: 'acme', [sym]: 'kept' });
			expect(context.actor).not.toBe(actor);
			expect('label' in (context.actor ?? {})).toBe(false);
			expect((context.actor as unknown as Record<symbol, unknown>)[sym]).toBe('kept');
		} finally {
			entriesSpy.mockRestore();
		}
	});
});

describe('core registry', () => {
	it('gives handlers a clock and random source, keeping the caller’s', async () => {
		const registry = createCommandRegistry();
		registry.register({
			name: 'time-read',
			description: 'Read the context clock',
			parameters: [],
			handler: async (_input, context) =>
				success({ now: context?.clock?.now(), roll: context?.random?.next() }),
		});

		const real = await registry.execute<{ now: number; roll: number }>('time-read', {});
		expect(typeof real.data?.now).toBe('number');

		const fixed = await registry.execute<{ now: number }>(
			'time-read',
			{},
			{
				clock: fixedClock(99),
				random: { next: () => 0.5 },
			}
		);
		expect(fixed.data).toEqual({ now: 99, roll: 0.5 });
	});
});
