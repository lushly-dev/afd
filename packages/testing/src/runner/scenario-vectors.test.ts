/**
 * @fileoverview Shared scenario vectors for partial list matching (F1) and step-level actor & scope (F10)
 * (`spec/scenarios.md`, `spec/scenarios.json`, #2096).
 */

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { error, success } from '@lushly-dev/afd-core';
import { describe, expect, it } from 'vitest';
import { parseScenarioString } from '../parsers/yaml.js';
import { InvalidExpectationError } from '../types/matchers.js';
import { evaluateResult } from './evaluator.js';
import { createExecutor } from './executor.js';
import { createInProcessExecutor } from './in-process-executor.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
const VECTORS = JSON.parse(readFileSync(resolve(REPO_ROOT, 'spec/scenarios.json'), 'utf8'));

describe('scenario partial list matching vectors (spec/scenarios.json, #2096)', () => {
	for (const tc of VECTORS.matchers) {
		it(tc.id, () => {
			const evaluated = evaluateResult(tc.actual, tc.expect);
			expect(evaluated.passed).toBe(tc.passed);
		});
	}

	for (const tc of VECTORS.invalidMatchers) {
		it(`invalid matcher rejected: ${tc.id}`, () => {
			expect(() => evaluateResult({ success: true, data: {} }, tc.expect)).toThrow(
				InvalidExpectationError
			);
		});
	}
});

describe('scenario step-level actor and scope vectors (spec/scenarios.json, #2096)', () => {
	for (const tc of VECTORS.invalidSteps) {
		it(`invalid step rejected at parse: ${tc.id}`, () => {
			const parsed = parseScenarioString(tc.yaml);
			expect(parsed.success).toBe(false);
		});
	}

	it('executes step-level actor, scope, references, isolation, and follow recovery inheritance', async () => {
		const parsed = parseScenarioString(VECTORS.stepContext.yaml);
		expect(parsed.success).toBe(true);
		if (!parsed.success) return;

		let prepared = false;
		const executor = createInProcessExecutor({
			handler: async (command, _input, context) => {
				const snapshot = {
					actor: context?.actor,
					scope: context?.scope,
				};
				if (command === 'echo-context') {
					return success(snapshot);
				}
				if (command === 'prep-action') {
					prepared = true;
					return success(snapshot);
				}
				if (command === 'gated-action') {
					if (!prepared) {
						return error('NEEDS_PREP', 'Run prep-action first', {
							suggestion: 'Call prep-action then retry',
							recovery: { kind: 'call', command: 'prep-action', thenRetry: true },
						});
					}
					return success(snapshot);
				}
				return error('COMMAND_NOT_FOUND', `Unknown command ${command}`);
			},
		});

		const result = await executor.execute(parsed.scenario);
		expect(result.outcome).toBe('pass');
		expect(result.passedSteps).toBe(parsed.scenario.steps.length);
	});

	it('step actor/scope do not mutate executor base context or leak across steps', async () => {
		const baseScope = { workspace: 'default-ws' };
		const baseContext = { actor: { kind: 'agent' as const, id: 'base-agent' }, scope: baseScope };
		const seen: Array<{ actor: unknown; scope: unknown }> = [];
		const parsed = parseScenarioString(
			[
				'name: isolation',
				'description: step overrides do not mutate base context',
				'job: isolation',
				'steps:',
				'  - command: mut',
				'    actor: human',
				'    scope: { workspace: step-ws }',
				'    expect: { success: true }',
				'  - command: check',
				'    expect:',
				'      success: true',
				'      data:',
				'        actor: { kind: agent, id: base-agent }',
				'        scope: { workspace: default-ws }',
			].join('\n')
		);
		expect(parsed.success).toBe(true);
		if (!parsed.success) return;

		const executor = createInProcessExecutor({
			context: baseContext,
			handler: async (command, _input, context) => {
				if (command === 'mut' && context?.scope && typeof context.scope === 'object') {
					(context.scope as Record<string, unknown>).mutated = true;
				}
				seen.push({ actor: context?.actor, scope: context?.scope });
				return success({ actor: context?.actor, scope: context?.scope });
			},
		});

		const result = await executor.execute(parsed.scenario);
		expect(result.outcome).toBe('pass');
		expect(baseContext.scope).toEqual({ workspace: 'default-ws' });
		expect(parsed.scenario.steps[0]?.scope).toEqual({ workspace: 'step-ws' });
		expect(seen[1]?.actor).toEqual({ kind: 'agent', id: 'base-agent' });
	});

	it('fails before dispatch when step reference resolves to non-string actor.id or invalid scope', async () => {
		const cases = [
			[
				'name: bad-actor-ref',
				'description: non-string actor.id',
				'job: bad-actor-ref',
				'steps:',
				'  - command: seed',
				'    expect: { success: true }',
				'  - command: echo',
				'    actor: { kind: human, id: "${{ steps[0].data.num }}" }',
				'    expect: { success: true }',
			].join('\n'),
			[
				'name: bad-scope-ref',
				'description: numeric scope',
				'job: bad-scope-ref',
				'steps:',
				'  - command: seed',
				'    expect: { success: true }',
				'  - command: echo',
				'    scope: "${{ steps[0].data.num }}"',
				'    expect: { success: true }',
			].join('\n'),
		];
		for (const yaml of cases) {
			const parsed = parseScenarioString(yaml);
			expect(parsed.success).toBe(true);
			if (!parsed.success) continue;
			const dispatched: string[] = [];
			const executor = createInProcessExecutor({
				handler: async (command) => {
					dispatched.push(command);
					return success({ num: 42 });
				},
			});
			const result = await executor.execute(parsed.scenario);
			expect(result.outcome).not.toBe('pass');
			expect(result.stepResults[1]?.outcome).toBe('error');
			expect(dispatched).toEqual(['seed']);
		}
	});

	it('ScenarioExecutor and supportsActorAndClock:false reject steps carrying actor or scope before fixture setup', async () => {
		for (const override of ['actor: human', 'scope: workspace-1']) {
			const parsed = parseScenarioString(
				[
					'name: cli-reject',
					'description: Remote/CLI executors must fail closed before fixture setup',
					'job: cli-reject',
					'fixture:',
					'  file: ./nonexistent-fixture.json',
					'steps:',
					'  - command: ping',
					`    ${override}`,
					'    expect: { success: true }',
				].join('\n')
			);
			expect(parsed.success).toBe(true);
			if (!parsed.success) continue;

			const cliResult = await createExecutor().execute(parsed.scenario);
			expect(cliResult.outcome).toBe('error');
			expect(cliResult.error?.type).toBe('unsupported');
			expect(cliResult.error?.message).toMatch(/actor|scope/i);
			expect(cliResult.stepResults[0]?.outcome).toBe('skip');

			const calls: string[] = [];
			const remoteInProcess = createInProcessExecutor({
				supportsActorAndClock: false,
				handler: async (command) => {
					calls.push(command);
					return success({ ok: true });
				},
			});
			const remoteResult = await remoteInProcess.execute(parsed.scenario);
			expect(remoteResult.outcome).toBe('error');
			expect(remoteResult.error?.type).toBe('unsupported');
			expect(remoteResult.error?.message).toMatch(/actor|scope/i);
			expect(calls).toEqual([]);
		}
	});

	it('executes step meta, expect.metadata, expect/follow references, and follow retry rules', async () => {
		const parsed = parseScenarioString(VECTORS.stepMeta.yaml);
		expect(parsed.success).toBe(true);
		if (!parsed.success) return;

		const seenKeys = new Set<string>();
		let retried = false;
		let prepared = false;
		const executor = createInProcessExecutor({
			handler: async (command, input, context, meta) => {
				const key = context?.idempotencyKey;
				if (command === 'echo-meta') {
					const replay = typeof key === 'string' && seenKeys.has(key);
					if (typeof key === 'string') seenKeys.add(key);
					return {
						success: true,
						confidence: 0.95,
						data: {
							...(meta !== undefined ? { meta } : {}),
							...(key !== undefined ? { key } : {}),
							tags: ['é', 1.0],
							minConf: 0.9,
						},
						metadata: {
							...(replay ? { idempotentReplay: true, seenKey: key } : {}),
						},
					};
				}
				if (command === 'retry-meta') {
					if (!retried) {
						retried = true;
						return {
							success: false,
							error: {
								code: 'BUSY',
								message: 'Try again',
								suggestion: 'Retry the call',
								recovery: { kind: 'retry' },
							},
							metadata: { stage: 'refused' },
						};
					}
					return success({ key, firstKey: 'k1' });
				}
				if (command === 'prep-meta') {
					prepared = true;
					return success({
						...(meta !== undefined ? { meta } : {}),
						...(key !== undefined ? { key } : {}),
					});
				}
				if (command === 'gated-meta') {
					if (!prepared) {
						return error('NEEDS_PREP', 'Run prep-meta first', {
							suggestion: 'Call prep-meta then retry',
							recovery: { kind: 'call', command: 'prep-meta', thenRetry: true },
						});
					}
					return success({ key, firstKey: 'k1' });
				}
				if (command === 'fix-meta') {
					if (input?.title !== 'good') {
						return error('BAD_INPUT', 'Title must be good', {
							suggestion: 'Use title good',
							recovery: { kind: 'fix-input', input: { title: 'good' } },
						});
					}
					return success({
						title: input.title,
						...(meta !== undefined ? { meta } : {}),
						...(key !== undefined ? { key } : {}),
					});
				}
				return error('COMMAND_NOT_FOUND', `Unknown command ${command}`);
			},
		});

		const result = await executor.execute(parsed.scenario);
		expect(result.outcome).toBe('pass');
		expect(result.passedSteps).toBe(parsed.scenario.steps.length);
	});

	it('executes warnings, alternatives, sources, and error.details across step expect, follow.expect, and follow.retry', async () => {
		const parsed = parseScenarioString(VECTORS.expectResultFields.yaml);
		expect(parsed.success, parsed.success ? '' : parsed.error).toBe(true);
		if (!parsed.success) return;

		let prepared = false;
		let approved = false;
		let retriedLock = false;
		const executor = createInProcessExecutor({
			handler: async (command, input) => {
				const id = String(input?.id ?? '');
				if (command === 'seed-rich') {
					return success(
						{ id: 'item-42', minCount: 1 },
						{
							warnings: [
								{ code: 'OUTDATED_SOURCE', message: 'Source is stale', severity: 'warning' },
							],
							alternatives: [
								{ data: { text: 'Formal' }, reason: 'More formal tone', confidence: 0.8 },
							],
							sources: [{ type: 'document', id: 'doc-1', title: 'Guide' }],
						}
					);
				}
				if (command === 'check-refs') {
					return success(
						{ id },
						{
							warnings: [
								{ code: 'OUTDATED_SOURCE', message: `Stale source for ${id}`, severity: 'warning' },
							],
							alternatives: [{ data: { text: 'Alt' }, reason: 'alt:More formal tone' }],
							sources: [{ type: 'document', id: 'doc-1', title: 'Guide' }],
						}
					);
				}
				if (command === 'prep-rich') {
					prepared = true;
					return success(
						{ ok: true },
						{
							warnings: [{ code: 'PREP_NOTICE', message: 'Prepared', severity: 'info' }],
							alternatives: [{ data: {}, reason: `prep:${id}` }],
							sources: [{ type: 'document', id: 'doc-1', title: 'Guide' }],
						}
					);
				}
				if (command === 'gated-rich') {
					if (!prepared) {
						return {
							success: false,
							error: {
								code: 'NEEDS_PREP',
								message: 'Run prep-rich first',
								suggestion: 'Call prep-rich then retry',
								details: { itemId: id, limits: { max: 5 } },
								recovery: {
									kind: 'call',
									command: 'prep-rich',
									input: { id },
									thenRetry: true,
								},
							},
							warnings: [{ code: 'OUTDATED_SOURCE', message: 'Pre-prep warning' }],
						};
					}
					return success(
						{ id },
						{
							warnings: [],
							alternatives: [{ data: {}, reason: `retry:${id}` }],
							sources: [{ type: 'document', id: 'doc-1', title: 'Guide' }],
						}
					);
				}
				if (command === 'approve-rich') {
					approved = true;
					return success(
						{ approved: true },
						{
							sources: [{ type: 'document', id: 'doc-1', title: 'Guide' }],
						}
					);
				}
				if (command === 'escalate-rich') {
					if (!approved) {
						return {
							success: false,
							error: {
								code: 'NEEDS_APPROVAL',
								message: 'Approval required',
								suggestion: 'Call approve-rich then retry',
								details: { itemId: id },
								recovery: {
									kind: 'call',
									command: 'approve-rich',
									thenRetry: true,
								},
							},
						};
					}
					return {
						success: false,
						error: {
							code: 'QUOTA_EXCEEDED',
							message: 'No quota left',
							details: { itemId: id, remaining: 0 },
						},
						warnings: [{ code: 'QUOTA_WARNING', message: 'Quota depleted' }],
					};
				}
				if (command === 'retry-details') {
					if (!retriedLock) {
						retriedLock = true;
						return {
							success: false,
							error: {
								code: 'TEMP_LOCKED',
								message: 'Temporarily locked',
								suggestion: 'Retry once',
								details: { itemId: id },
								recovery: { kind: 'retry' },
							},
						};
					}
					return {
						success: false,
						error: {
							code: 'PERMANENT_LOCKED',
							message: 'Permanently locked',
							details: { itemId: id, lockedBy: 'alice' },
						},
						warnings: [{ code: 'LOCK_ESCALATED', message: 'Lock is permanent' }],
					};
				}
				return error('COMMAND_NOT_FOUND', `Unknown command ${command}`);
			},
		});

		const result = await executor.execute(parsed.scenario);
		expect(result.outcome, JSON.stringify(result.stepResults, null, 2)).toBe('pass');
		expect(result.passedSteps).toBe(parsed.scenario.steps.length);
	});

	for (const tc of VECTORS.nullResultFieldRefs) {
		it(`whole-block null reference rejected at evaluation: ${tc.id}`, async () => {
			const parsed = parseScenarioString(tc.yaml);
			expect(parsed.success, parsed.success ? '' : parsed.error).toBe(true);
			if (!parsed.success) return;

			const executor = createInProcessExecutor({
				handler: async (command) => {
					if (command === 'seed') {
						return success({ unset: null });
					}
					return error('E', 'err');
				},
			});
			const result = await executor.execute(parsed.scenario);
			expect(result.stepResults[1]?.outcome).toBe('error');
			expect(result.stepResults[1]?.error?.type).toBe('parse_error');
		});
	}

	it('resolves hyphenated bracket, numeric dot, and bare bracket array paths in step references', async () => {
		const parsed = parseScenarioString(VECTORS.stepReferences.yaml);
		expect(parsed.success).toBe(true);
		if (!parsed.success) return;

		const executor = createInProcessExecutor({
			handler: async (command, input) => {
				if (command === 'seed-order') {
					return success({
						'line-items': [{ name: 'alpha' }, { name: 'beta' }],
						matrix: [['x', 'y']],
					});
				}
				if (command === 'echo-order') {
					return success(input ?? {});
				}
				return error('COMMAND_NOT_FOUND', `Unknown command ${command}`);
			},
		});

		const result = await executor.execute(parsed.scenario);
		expect(result.outcome).toBe('pass');
		expect(result.passedSteps).toBe(parsed.scenario.steps.length);
	});
});
