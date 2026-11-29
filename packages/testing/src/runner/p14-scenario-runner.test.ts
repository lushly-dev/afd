/**
 * @lushly-dev/afd-testing - P14 scenario runner tests
 *
 * Covers:
 * - Step references (`${{ steps[i]... }}`) inside expectations and follow blocks
 * - Expectations on `alternatives`, `warnings`, `sources`, and `error.details`
 * - Per-step `actor`, deterministic scenario `clock`, and `advanceClockMs`
 * - Fixture seeding for `pluginRecords` and workspace `collections`
 */

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CommandContext, CommandResult } from '@lushly-dev/afd-core';
import { failure, fixedClock, success } from '@lushly-dev/afd-core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { genericAdapter } from '../adapters/generic.js';
import { parseScenarioString } from '../parsers/yaml.js';
import type { Scenario } from '../types/scenario.js';
import { evaluateResult } from './evaluator.js';
import { type CommandHandler, InProcessExecutor, validateScenario } from './executor.js';
import { applyFixture, type FixtureData, loadFixture } from './fixture-loader.js';

const tempDirs: string[] = [];
afterEach(async () => {
	await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('P14: step references inside expectations', () => {
	it('resolves exact, embedded, nested, matcher, and error.details references in expect', async () => {
		const yaml = `
name: Step references in expectations
description: Verify step references resolve across expectation fields
job: step-refs-in-expect
steps:
  - command: item-create
    input: { title: "Alpha Note", count: 3 }
    expect:
      success: true
      data:
        id: { exists: true }
  - command: item-get
    input: { id: "\${{ steps[0].data.id }}" }
    expect:
      success: true
      reasoning: "Loaded \${{ steps[0].data.title }}"
      data:
        id: "\${{ steps[0].data.id }}"
        summary: { contains: "\${{ steps[0].data.title }}" }
        count: { gte: "\${{ steps[0].data.count }}" }
        nested:
          ownerId: "\${{ steps[0].data.id }}"
          tags: ["\${{ steps[0].data.title }}"]
      sources:
        - type: document
          id: "\${{ steps[0].data.id }}"
  - command: item-delete
    input: { id: "\${{ steps[0].data.id }}" }
    expect:
      success: false
      error:
        code: LOCKED
        message: "\${{ steps[0].data.id }}"
        details:
          itemId: "\${{ steps[0].data.id }}"
`;
		const parsed = parseScenarioString(yaml);
		expect(parsed.success, parsed.success ? '' : parsed.error).toBe(true);
		if (!parsed.success) return;

		const handler: CommandHandler = async (command, input) => {
			if (command === 'item-create') {
				return success({ id: 'item-42', title: input?.title, count: input?.count });
			}
			if (command === 'item-get') {
				return success(
					{
						id: input?.id,
						summary: 'Summary of Alpha Note',
						count: 5,
						nested: { ownerId: input?.id, tags: ['Alpha Note'] },
					},
					{
						reasoning: 'Loaded Alpha Note from store',
						sources: [{ type: 'document', id: String(input?.id), title: 'Alpha Note' }],
					}
				);
			}
			return failure({
				code: 'LOCKED',
				message: `Item ${input?.id} is locked`,
				details: { itemId: input?.id, lockedBy: 'alice' },
			});
		};

		const result = await new InProcessExecutor({ handler }).execute(parsed.scenario);
		expect(result.outcome, JSON.stringify(result.stepResults, null, 2)).toBe('pass');
		expect(result.passedSteps).toBe(3);
	});

	it('resolves step references inside follow.expect and follow.retry', async () => {
		let resumed = false;
		const handler: CommandHandler = async (command, input) => {
			if (command === 'seed-token') {
				return success({ token: 'tok-99', expectedLabel: 'ready-tok-99' });
			}
			if (command === 'unlock') {
				resumed = true;
				return success({ unlockedToken: input?.token });
			}
			if (command === 'run-job') {
				if (!resumed) {
					return failure({
						code: 'PAUSED',
						message: 'Paused',
						suggestion: 'Unlock first',
						recovery: { kind: 'call', command: 'unlock', needs: ['token'], thenRetry: true },
					});
				}
				return success({ label: `ready-${input?.token}` });
			}
			return failure({ code: 'UNKNOWN', message: command });
		};

		const scenario: Scenario = {
			name: 'Follow expectation refs',
			description: 'Resolve step references in follow.expect and follow.retry',
			job: 'follow-expect-refs',
			tags: [],
			steps: [
				{ command: 'seed-token', expect: { success: true } },
				{
					command: 'run-job',
					input: { token: '${{ steps[0].data.token }}' },
					expect: { success: false, error: { code: 'PAUSED' } },
					follow: {
						input: { token: '${{ steps[0].data.token }}' },
						expect: {
							success: true,
							data: { unlockedToken: '${{ steps[0].data.token }}' },
						},
						retry: {
							success: true,
							data: { label: '${{ steps[0].data.expectedLabel }}' },
						},
					},
				},
			],
		};

		const result = await new InProcessExecutor({ handler }).execute(scenario);
		expect(result.outcome, JSON.stringify(result.stepResults, null, 2)).toBe('pass');
	});

	it('reports reference_error for unresolved step references in expect and catches forward refs in validateScenario', async () => {
		const scenario: Scenario = {
			name: 'Bad expect ref',
			description: 'References a missing field in expect',
			job: 'bad-expect-ref',
			tags: [],
			steps: [
				{ command: 'first', expect: { success: true } },
				{
					command: 'second',
					expect: { success: true, data: { id: '${{ steps[0].data.missingField }}' } },
				},
			],
		};

		const result = await new InProcessExecutor({
			handler: async () => success({ id: '1' }),
		}).execute(scenario);
		expect(result.stepResults[1]?.outcome).toBe('error');
		expect(result.stepResults[1]?.error?.type).toBe('reference_error');

		const forward: Scenario = {
			name: 'Forward ref',
			description: 'Step 1 references itself in expect',
			job: 'forward-ref',
			tags: [],
			steps: [
				{
					command: 'first',
					expect: { success: true, data: { id: '${{ steps[0].data.id }}' } },
				},
			],
		};
		const validation = await validateScenario(forward);
		expect(validation.valid).toBe(false);
		expect(validation.errors).toContain(
			'Step 1: Invalid reference to step 0 (can only reference earlier steps)'
		);
	});
});

describe('P14: expectations on alternatives, warnings, sources, and error.details', () => {
	it('evaluates alternatives, warnings, and sources via matchers and item assertions', () => {
		const cmdResult: CommandResult<unknown> = success(
			{ text: 'Short draft' },
			{
				alternatives: [
					{ data: { text: 'Formal draft' }, reason: 'More formal tone', confidence: 0.72 },
					{ data: { text: 'Casual draft' }, reason: 'Friendlier tone', confidence: 0.65 },
				],
				warnings: [
					{ code: 'OUTDATED_SOURCE', message: 'Style guide is 6 months old', severity: 'warning' },
				],
				sources: [{ type: 'document', id: 'guide-1', title: 'Style Guide', relevance: 0.9 }],
			}
		);

		const pass = evaluateResult(cmdResult, {
			success: true,
			alternatives: [
				{ reason: { contains: 'formal' }, confidence: { gte: 0.7 } },
				{ data: { text: 'Casual draft' } },
			],
			warnings: [{ code: 'OUTDATED_SOURCE', message: { contains: '6 months' } }],
			sources: { length: 1 },
		});
		expect(pass.passed, JSON.stringify(pass.assertions, null, 2)).toBe(true);

		const fail = evaluateResult(cmdResult, {
			success: true,
			alternatives: { length: 3 },
			warnings: [{ code: 'DIFFERENT_CODE' }],
			sources: [{ type: 'url', id: 'other' }],
		});
		expect(fail.passed).toBe(false);
		expect(fail.assertions.filter((a) => !a.passed).map((a) => a.path)).toEqual([
			'alternatives',
			'warnings[0].code',
			'sources[0].type',
			'sources[0].id',
		]);
	});

	it('evaluates error.details with field assertions, dot-paths, and matchers', () => {
		const errResult = failure(
			{
				code: 'VALIDATION_ERROR',
				message: 'Invalid input',
				details: { field: 'title', limits: { max: 120 }, retryAfterMs: 500 },
			},
			{
				warnings: [{ code: 'PARTIAL_PARSE', message: 'Truncated preview' }],
			}
		);

		const pass = evaluateResult(errResult, {
			success: false,
			error: {
				code: 'VALIDATION_ERROR',
				details: {
					field: 'title',
					'limits.max': { lte: 200 },
					retryAfterMs: { gte: 100 },
				},
			},
			warnings: [{ code: 'PARTIAL_PARSE' }],
		});
		expect(pass.passed, JSON.stringify(pass.assertions, null, 2)).toBe(true);

		const missingDetails = evaluateResult(failure({ code: 'NOT_FOUND', message: 'Missing' }), {
			success: false,
			error: { code: 'NOT_FOUND', details: { id: 'abc' } },
		});
		expect(missingDetails.passed).toBe(false);
		expect(missingDetails.assertions.find((a) => !a.passed)?.path).toBe('error.details');

		const absentMatcher = evaluateResult(failure({ code: 'NOT_FOUND', message: 'Missing' }), {
			success: false,
			error: { code: 'NOT_FOUND', details: { notExists: true } },
		});
		expect(absentMatcher.passed).toBe(true);
	});

	it('parses and validates new expectation fields in YAML', () => {
		const valid = parseScenarioString(`
name: Rich expectations
description: Check alternatives, warnings, sources, and error.details
job: rich-expectations
steps:
  - command: draft-create
    expect:
      success: true
      alternatives:
        - reason: { contains: "formal" }
      warnings: { length: 0 }
      sources:
        - type: document
  - command: draft-delete
    expect:
      success: false
      error:
        code: FORBIDDEN
        details:
          reason: "affirmed"
`);
		expect(valid.success, valid.success ? '' : valid.error).toBe(true);

		const invalidWarnings = parseScenarioString(`
name: Bad warnings
description: Non-array non-matcher warnings
job: bad-warnings
steps:
  - command: draft-create
    expect:
      success: true
      warnings: "not-valid"
`);
		expect(invalidWarnings.success).toBe(false);
		if (!invalidWarnings.success) {
			expect(invalidWarnings.error).toContain("'warnings' must be an array or a matcher object");
		}

		const invalidDetails = parseScenarioString(`
name: Bad error details
description: Non-object error.details
job: bad-details
steps:
  - command: draft-create
    expect:
      success: false
      error:
        details: "oops"
`);
		expect(invalidDetails.success).toBe(false);
		if (!invalidDetails.success) {
			expect(invalidDetails.error).toContain("'error.details' must be an object");
		}
	});
});

describe('P14: per-step actor, scenario clock, and advanceClockMs', () => {
	it('parses and propagates per-step actor and advances the scenario clock', async () => {
		const parsed = parseScenarioString(`
name: Actor and clock scenario
description: Exercises human and agent actors with deterministic clock advancement
job: actor-clock
clock: "2026-06-01T12:00:00.000Z"
steps:
  - command: idea-capture
    actor: agent
    expect:
      success: true
      data:
        actorKind: agent
        now: 1780315200000
  - command: idea-review
    actor:
      kind: human
      id: "user-1"
      label: "Jason"
    advanceClockMs: 60000
    expect:
      success: true
      data:
        actorKind: human
        actorId: "user-1"
        now: 1780315260000
  - command: idea-sync
    actor:
      kind: service
      id: "sync-bot"
      onBehalfOf: "user-1"
    advanceClockMs: 5000
    expect:
      success: true
      data:
        actorKind: service
        onBehalfOf: "user-1"
        now: 1780315265000
  - command: idea-default
    expect:
      success: true
      data:
        actorKind: test
        now: 1780315265000
`);
		expect(parsed.success, parsed.success ? '' : parsed.error).toBe(true);
		if (!parsed.success) return;

		const seen: Array<{ command: string; context?: CommandContext }> = [];
		const handler: CommandHandler = async (command, _input, context) => {
			seen.push({ command, context });
			return success({
				actorKind: context?.actor?.kind,
				actorId: context?.actor?.id,
				onBehalfOf: context?.actor?.onBehalfOf,
				now: context?.clock?.now(),
			});
		};

		const result = await new InProcessExecutor({ handler }).execute(parsed.scenario);
		expect(result.outcome, JSON.stringify(result.stepResults, null, 2)).toBe('pass');
		expect(seen.map((s) => s.context?.actor?.kind)).toEqual(['agent', 'human', 'service', 'test']);
	});

	it('advances an externally provided ManualClock when scenario.clock is omitted', async () => {
		const clock = fixedClock('2026-01-01T00:00:00.000Z');
		const timestamps: number[] = [];

		const scenario: Scenario = {
			name: 'External clock advance',
			description: 'Advances executor ManualClock',
			job: 'ext-clock',
			tags: [],
			steps: [
				{ command: 'step-a', expect: { success: true } },
				{ command: 'step-b', advanceClockMs: 1500, expect: { success: true } },
			],
		};

		const result = await new InProcessExecutor({
			context: { clock },
			handler: async (_cmd, _input, ctx) => {
				timestamps.push(ctx?.clock?.now() ?? -1);
				return success({});
			},
		}).execute(scenario);

		expect(result.outcome).toBe('pass');
		const [first, second] = timestamps;
		expect(first).toBeDefined();
		expect(second).toBeDefined();
		expect((second ?? 0) - (first ?? 0)).toBe(1500);
		expect(clock.now()).toBe(Date.parse('2026-01-01T00:00:01.500Z'));
	});

	it('rejects invalid clock, actor, and advanceClockMs in YAML', () => {
		const badClock = parseScenarioString(`
name: Bad clock
description: Invalid timestamp
job: bad-clock
clock: "not-a-timestamp"
steps:
  - command: a
    expect: { success: true }
`);
		expect(badClock.success).toBe(false);

		const badActor = parseScenarioString(`
name: Bad actor
description: Unknown actor kind
job: bad-actor
steps:
  - command: a
    actor: robot
    expect: { success: true }
`);
		expect(badActor.success).toBe(false);

		const badAdvance = parseScenarioString(`
name: Bad advance
description: Negative clock advance
job: bad-advance
steps:
  - command: a
    advanceClockMs: -10
    expect: { success: true }
`);
		expect(badAdvance.success).toBe(false);
	});
});

describe('P14: pluginRecords and workspace collections fixtures', () => {
	it('applies collections and pluginRecords through hooks and reports failures', async () => {
		const seededCollections: Array<{ name: string; own?: boolean; count: number }> = [];
		const seededRecords: Array<{ plugin: string; kind?: string; count: number }> = [];

		const fixture: FixtureData = {
			app: 'umbel-workspace',
			collections: {
				notes: { own: true, entries: [{ path: 'intro.md', content: 'Hello' }] },
				drafts: [{ path: 'd1.md', content: 'Draft 1' }],
			},
			pluginRecords: {
				'ideas/idea': [{ id: 'idea-1', statement: 'First idea' }],
				ideas: {
					review: [{ id: 'rev-1', status: 'staged' }],
				},
			},
			setup: [{ command: 'workspace-refresh', input: { force: true } }],
		};

		const commands: Array<{ command: string; input?: Record<string, unknown> }> = [];
		const result = await applyFixture(
			fixture,
			async (command, input) => {
				commands.push({ command, input });
				return success({ ok: true });
			},
			{
				onCollections: async (name, collection) => {
					seededCollections.push({
						name,
						own: collection.own,
						count: collection.entries?.length ?? 0,
					});
				},
				onPluginRecords: async (pluginKey, records, { kind }) => {
					seededRecords.push({ plugin: pluginKey, kind, count: records.length });
				},
			}
		);

		expect(result.success).toBe(true);
		expect(seededCollections).toEqual([
			{ name: 'notes', own: true, count: 1 },
			{ name: 'drafts', own: undefined, count: 1 },
		]);
		expect(seededRecords).toEqual([
			{ plugin: 'ideas/idea', kind: undefined, count: 1 },
			{ plugin: 'ideas', kind: 'review', count: 1 },
		]);
		expect(commands).toEqual([{ command: 'workspace-refresh', input: { force: true } }]);

		const failedHook = await applyFixture(fixture, vi.fn().mockResolvedValue(success({})), {
			onCollections: async () => failure({ code: 'COLLECTION_ERROR', message: 'Disk full' }),
		});
		expect(failedHook.success).toBe(false);
		expect(failedHook.error).toContain('COLLECTION_ERROR: Disk full');
	});

	it('falls back to fixture-seed-collection and fixture-seed-records commands when hooks are omitted', async () => {
		const calls: Array<{ command: string; input?: Record<string, unknown> }> = [];
		const result = await applyFixture(
			{
				collections: { ownNotes: { own: true, entries: [{ path: 'a.md', content: 'A' }] } },
				pluginRecords: { ideas: { idea: [{ id: 'i1' }] } },
			},
			async (command, input) => {
				calls.push({ command, input });
				return success({ seeded: true });
			}
		);

		expect(result.success).toBe(true);
		expect(calls).toEqual([
			{
				command: 'fixture-seed-collection',
				input: {
					collection: 'ownNotes',
					own: true,
					entries: [{ path: 'a.md', content: 'A' }],
				},
			},
			{
				command: 'fixture-seed-records',
				input: {
					plugin: 'ideas',
					kind: 'idea',
					records: [{ id: 'i1' }],
				},
			},
		]);
	});

	it('validates pluginRecords and collections shapes and loads/merges them in InProcessExecutor', async () => {
		const dir = await mkdtemp(join(tmpdir(), 'afd-p14-fixture-'));
		tempDirs.push(dir);
		await mkdir(join(dir, 'fixtures'), { recursive: true });
		await writeFile(
			join(dir, 'fixtures/base.json'),
			JSON.stringify({
				app: 'umbel',
				collections: {
					personal: { own: true, entries: [{ path: 'a.md', content: 'base' }] },
				},
				pluginRecords: {
					ideas: { idea: [{ id: 'idea-base' }] },
				},
			})
		);
		await writeFile(
			join(dir, 'fixtures/main.json'),
			JSON.stringify({
				collections: {
					shared: [{ path: 'b.md', content: 'shared' }],
				},
			})
		);

		const loaded = await loadFixture(
			{ file: 'fixtures/main.json', base: 'base.json' },
			{ basePath: dir, validate: true }
		);
		expect(loaded.success, loaded.success ? '' : loaded.error).toBe(true);
		if (loaded.success) {
			expect(Object.keys(loaded.data.collections ?? {}).sort()).toEqual(['personal', 'shared']);
			expect(loaded.data.pluginRecords).toEqual({ ideas: { idea: [{ id: 'idea-base' }] } });
		}

		const badValidation = await genericAdapter.fixture.validate?.({
			app: 'umbel',
			pluginRecords: { ideas: 'not-valid' },
			collections: { personal: 42 },
		});
		expect(badValidation?.valid).toBe(false);
		expect(badValidation?.errors?.length).toBeGreaterThanOrEqual(2);

		let hookClockNow: number | undefined;
		const scenario: Scenario = {
			name: 'Fixture hooks in executor',
			description: 'InProcessExecutor forwards pluginRecords and collections hooks with clock',
			job: 'executor-fixture-hooks',
			tags: [],
			clock: '2026-09-01T00:00:00.000Z',
			fixture: { file: 'fixtures/main.json', base: 'base.json' },
			steps: [{ command: 'ideas-list', expect: { success: true } }],
		};

		const execResult = await new InProcessExecutor({
			basePath: dir,
			onPluginRecords: async (_plugin, _records, ctx) => {
				hookClockNow = ctx.clock?.now();
			},
			onCollections: async () => {},
			handler: async () => success({ count: 1 }),
		}).execute(scenario);

		expect(execResult.outcome).toBe('pass');
		expect(hookClockNow).toBe(Date.parse('2026-09-01T00:00:00.000Z'));
	});

	it('stops immediately on first failed ctx.handler call inside void hooks and preserves appliedCommands', async () => {
		const calls: string[] = [];
		const fixture: FixtureData = {
			app: 'umbel',
			collections: {
				notes: { entries: [{ path: 'a.md' }] },
				drafts: { entries: [{ path: 'b.md' }] },
			},
			setup: [{ command: 'should-not-run', input: {} }],
		};

		const res = await applyFixture(
			fixture,
			async (command) => {
				calls.push(command);
				return failure({ code: 'INNER_FAIL', message: 'boom' });
			},
			{
				onCollections: async (name, _col, ctx) => {
					await ctx.handler(`seed-${name}`, { name });
				},
			}
		);

		expect(res.success).toBe(false);
		expect(calls).toEqual(['seed-notes']);
		expect(res.appliedCommands).toEqual([{ command: 'seed-notes', input: { name: 'notes' } }]);
	});

	it('keeps collection map key authoritative over descriptor collection field', async () => {
		const seen: Array<{ command: string; input?: Record<string, unknown> }> = [];
		const fixture: FixtureData = {
			app: 'umbel',
			collections: {
				notes: { collection: 'other', entries: [] } as unknown as {
					entries: Record<string, unknown>[];
				},
			},
		};
		const res = await applyFixture(fixture, async (command, input) => {
			seen.push({ command, input });
			return success({ ok: true });
		});
		expect(res.success).toBe(true);
		expect(seen[0]?.input?.collection).toBe('notes');
		expect(res.appliedCommands[0]?.input).toMatchObject({ collection: 'notes' });
	});
});

describe('P14: review regression tests (multi-ref, null refs, remote actor/clock)', () => {
	it('interpolates multiple references in one expectation string and allows exact collection/confidence refs', async () => {
		const yaml = `
name: Multi-ref and typed refs
description: Exercises multi-token interpolation and exact collection/confidence refs
job: multi-ref-check
steps:
  - command: first-step
    expect:
      success: true
  - command: second-step
    expect:
      success: true
      data:
        combined: "\${{ steps[0].data.a }}/\${{ steps[0].data.b }}"
      sources: "\${{ steps[0].sources }}"
      confidence: "\${{ steps[0].confidence }}"
`;
		const parsed = parseScenarioString(yaml);
		expect(parsed.success).toBe(true);
		if (!parsed.success) throw new Error(parsed.error);

		const executor = new InProcessExecutor({
			handler: async (command) => {
				if (command === 'first-step') {
					return success(
						{ a: 'alpha', b: 'beta' },
						{
							confidence: 0.9,
							sources: [{ type: 'doc', id: 'd1', title: 'Doc 1' }],
						}
					);
				}
				return success(
					{ combined: 'alpha/beta' },
					{
						confidence: 0.95,
						sources: [{ type: 'doc', id: 'd1', title: 'Doc 1' }],
					}
				);
			},
		});

		const result = await executor.execute(parsed.scenario);
		expect(result.outcome).toBe('pass');
	});

	it('rejects error.code step reference resolving to null instead of silently passing', async () => {
		const scenario: Scenario = {
			name: 'Null error.code ref',
			description: 'Error code reference resolving to null must fail validation',
			job: 'null-code-ref',
			tags: [],
			steps: [
				{ command: 'first', expect: { success: true } },
				{
					command: 'second',
					expect: {
						success: false,
						error: { code: '${{ steps[0].data.nullable }}' },
					},
				},
			],
		};

		const executor = new InProcessExecutor({
			handler: async (command) =>
				command === 'first'
					? success({ nullable: null })
					: failure({ code: 'WRONG', message: 'actual failure' }),
		});

		const result = await executor.execute(scenario);
		expect(result.outcome).toBe('partial');
		expect(result.stepResults[1]?.outcome).toBe('error');
		expect(result.stepResults[1]?.error?.type).toBe('parse_error');
	});

	it('rejects clock, actor, and advanceClockMs when supportsActorAndClock is false', async () => {
		const handler = vi.fn().mockResolvedValue(success({ ok: true }));
		const executor = new InProcessExecutor({ handler, supportsActorAndClock: false });

		const withActor: Scenario = {
			name: 'Remote actor',
			description: 'Cannot run actor remotely',
			job: 'remote-actor',
			tags: [],
			steps: [{ command: 'op', actor: 'human', expect: { success: true } }],
		};
		const resActor = await executor.execute(withActor);
		expect(resActor.outcome).toBe('error');
		expect(resActor.error?.type).toBe('unsupported');
		expect(handler).not.toHaveBeenCalled();

		const withClock: Scenario = {
			name: 'Remote clock',
			description: 'Cannot run clock remotely',
			job: 'remote-clock',
			tags: [],
			clock: '2026-01-01T00:00:00Z',
			steps: [{ command: 'op', expect: { success: true } }],
		};
		const resClock = await executor.execute(withClock);
		expect(resClock.outcome).toBe('error');
		expect(resClock.error?.type).toBe('unsupported');
		expect(handler).not.toHaveBeenCalled();
	});
});
