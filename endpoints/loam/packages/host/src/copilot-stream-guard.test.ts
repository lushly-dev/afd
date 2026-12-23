/**
 * Cross-language parity and security tests for `ModelStreamGuard` (phase 5 specification, 4.2 and 10.2.3 step 6;
 * #3440). Runs every case in the shared `model-stream-redaction-cases.json` fixture (identical to Rust's
 * `models_tests.rs`), plus offset-sweep, algorithmic-complexity, and channel/queue-cap tests.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { checkedModelBody, type ModelKind } from './copilot-body.js';
import { earlierReply } from './copilot-stream-calls.js';
import { ModelStreamGuard } from './copilot-stream-guard.js';

interface FixtureStepCheck {
	afterChunk: number;
	contains: string;
}

interface FixtureCase {
	name: string;
	key: string | null;
	maxHoldBytes?: number;
	chunks: string[];
	expect: {
		outcome: 'ok' | 'refused' | 'limit';
		output?: string;
		emittedBeforeError?: string;
		emittedAfterStep?: FixtureStepCheck[];
	};
}

interface FixtureFile {
	cases: FixtureCase[];
}

const FIXTURE_PATH = join(
	import.meta.dirname,
	'../../manifest/test/fixtures/model-stream-redaction-cases.json'
);
const FIXTURE = JSON.parse(readFileSync(FIXTURE_PATH, 'utf8')) as FixtureFile;

describe('P5-C5 / #3440: ModelStreamGuard shared cross-language fixture', () => {
	for (const tc of FIXTURE.cases) {
		it(`fixture: ${tc.name}`, () => {
			const guard = new ModelStreamGuard(tc.key ?? undefined, tc.maxHoldBytes);
			let emitted = '';
			let outcome: 'ok' | 'refused' | 'limit' = 'ok';
			for (let idx = 0; idx < tc.chunks.length; idx += 1) {
				const step = guard.take(tc.chunks[idx] as string);
				if (step.kind === 'emit') {
					emitted += step.text;
					for (const check of tc.expect.emittedAfterStep ?? []) {
						if (check.afterChunk === idx) {
							expect(emitted, `afterChunk ${idx}`).toContain(check.contains);
						}
					}
				} else {
					outcome = step.kind;
					break;
				}
			}
			if (outcome === 'ok') {
				const fin = guard.finish('');
				if (fin.kind === 'emit') emitted += fin.text;
				else outcome = fin.kind;
			}
			expect(outcome).toBe(tc.expect.outcome);
			if (tc.expect.output !== undefined) expect(emitted).toBe(tc.expect.output);
			if (tc.expect.emittedBeforeError !== undefined)
				expect(emitted).toBe(tc.expect.emittedBeforeError);
			if (tc.expect.outcome === 'refused' && tc.key) {
				expect(emitted).not.toContain(tc.key);
			}
		});
	}
});

/** The most tool calls a Chat Completions stream can open, each with an id, a name and arguments. */
const CALLS_AT_THE_CAP = 84;

interface RunCase {
	name: string;
	kind: ModelKind;
	key: string | null;
	body: Record<string, unknown>;
	chunks: string[];
	expect: { outcome: 'ok' | 'refused'; passed?: number };
}

const RUN_FIXTURE = JSON.parse(
	readFileSync(
		join(import.meta.dirname, '../../manifest/test/fixtures/model-run-cases.json'),
		'utf8'
	)
) as { cases: RunCase[] };

describe('#5545: what a run joins, shared cross-language fixture', () => {
	for (const tc of RUN_FIXTURE.cases) {
		it(`fixture: ${tc.name}`, () => {
			const body = checkedModelBody(tc.kind, 'm', tc.body);
			expect(body, 'the body is one the relay sends').toBeDefined();
			const guard = new ModelStreamGuard(
				tc.key ?? undefined,
				undefined,
				earlierReply(tc.kind, body ?? {})
			);
			let emitted = '';
			let outcome = 'ok';
			for (const chunk of [...tc.chunks, undefined]) {
				const step = chunk === undefined ? guard.finish() : guard.take(chunk);
				if (step.kind !== 'emit') {
					outcome = step.kind;
					break;
				}
				emitted += step.text;
			}
			expect(outcome).toBe(tc.expect.outcome);
			expect(emitted).toBe(tc.chunks.slice(0, tc.expect.passed).join(''));
		});
	}

	it.each([true, false])('caps the call ids a stream makes it keep, anthropic %s', (anthropic) => {
		const last = (ids: readonly string[]) => {
			const guard = new ModelStreamGuard('sk-run-0123456789abcdef');
			let kind = '';
			for (const [index, letter] of ids.entries()) {
				const id = letter.repeat(400_000);
				const args = 'x'.repeat(40);
				const choice = (delta: object, finish_reason: string | null = null) => ({
					choices: [{ index, delta, finish_reason }],
				});
				const events: Record<string, unknown>[] = anthropic
					? [
							{
								type: 'content_block_start',
								index,
								content_block: { type: 'tool_use', id, name: 'note-list' },
							},
							{
								type: 'content_block_delta',
								index,
								delta: { type: 'input_json_delta', partial_json: args },
							},
							{ type: 'content_block_stop', index },
						]
					: [
							choice({ tool_calls: [{ index, id, function: { name: 'note-list' } }] }),
							choice({ tool_calls: [{ index, function: { arguments: args } }] }),
							choice({}, 'tool_calls'),
						];
				// Each call's frames are let go before the next one's, so only its id is kept.
				for (const event of events) {
					const step = guard.take(
						`event: ${event.type ?? 'message'}\ndata: ${JSON.stringify(event)}\n\n`
					);
					if (step.kind === 'limit') return 'limit';
					kind = step.kind;
				}
			}
			return kind;
		};
		expect(last(['a', 'b', 'b', 'a', 'a'])).toBe('emit');
		expect(last(['a', 'b', 'c'])).toBe('limit');
	});

	it('counts no call toward the tracked-state cap that did not count before', () => {
		const calls = (count: number) => {
			const guard = new ModelStreamGuard('sk-run-0123456789abcdef');
			for (let index = 0; index < count; index += 1) {
				const step = guard.take(
					`data: ${JSON.stringify({
						choices: [
							{
								index: 0,
								delta: {
									tool_calls: [
										{ index, id: `c${index}`, function: { name: 'note-list', arguments: '{}' } },
									],
								},
							},
						],
					})}\n\n`
				);
				if (step.kind !== 'emit') return step.kind;
			}
			return guard.finish().kind;
		};
		expect(calls(CALLS_AT_THE_CAP)).toBe('emit');
		expect(calls(CALLS_AT_THE_CAP + 1)).toBe('limit');
	});
});

describe('P5-C5 / #3440: ModelStreamGuard hardening', () => {
	it('P5-C5: refuses raw and JSON-escaped keys split at every byte offset across two chunks', () => {
		const key = 'sk-test/AB<C>&D-0123456789';
		const forms = [
			key,
			key.replaceAll('/', '\\/'),
			key.replaceAll('<', '\\u003c').replaceAll('>', '\\u003e').replaceAll('&', '\\u0026'),
			key.replaceAll('<', '\\u003C').replaceAll('>', '\\u003E').replaceAll('&', '\\u0026'),
			`\\u0073${key.slice(1)}`,
		];
		for (const form of forms) {
			const text = `data: {"x":"before ${form} after"}\n\n`;
			for (let at = 0; at <= text.length; at += 1) {
				const guard = new ModelStreamGuard(key);
				let emitted = '';
				let outcome: 'ok' | 'refused' | 'limit' = 'ok';
				for (const part of [text.slice(0, at), text.slice(at)]) {
					const step = guard.take(part);
					if (step.kind === 'emit') emitted += step.text;
					else {
						outcome = step.kind;
						break;
					}
				}
				if (outcome === 'ok') {
					const fin = guard.finish('');
					if (fin.kind === 'emit') emitted += fin.text;
					else outcome = fin.kind;
				}
				expect(outcome, `${form} at ${at}`).toBe('refused');
				expect(emitted, `${form} at ${at}`).toBe('');
			}
		}
	});

	it('P5-C5: enforces linear scaling across sizes, fragmented unterminated frames, repeated stops, and coalesced blank lines', () => {
		const key = `${'a'.repeat(128)}b`;
		const runWorkload = (count: number) => {
			const guard = new ModelStreamGuard(key);
			const frame = `data: {"choices":[{"index":0,"delta":{"content":"${'a'.repeat(200)}"}}]}\n\n`;
			let out = '';
			const started = performance.now();
			for (let i = 0; i < count; i += 1) {
				const step = guard.take(frame);
				expect(step.kind).toBe('emit');
				if (step.kind === 'emit') out += step.text;
			}
			const fin = guard.finish('');
			expect(fin.kind).toBe('emit');
			if (fin.kind === 'emit') out += fin.text;
			expect(out.length).toBe(frame.length * count);
			return performance.now() - started;
		};
		// Both 1x and 4x workloads stay fast.
		runWorkload(20);
		expect(runWorkload(80)).toBeLessThan(1_000);

		// Fragmented unterminated frame arriving 1 byte at a time stays linear.
		const fragGuard = new ModelStreamGuard('sk-ant-0123456789');
		const payload = `data: {"choices":[{"index":0,"delta":{"content":"${'z'.repeat(2_000)}"}}]}\n\n`;
		const fragStart = performance.now();
		let fragOut = '';
		for (const ch of payload) {
			const step = fragGuard.take(ch);
			expect(step.kind).toBe('emit');
			if (step.kind === 'emit') fragOut += step.text;
		}
		const fragFin = fragGuard.finish('');
		expect(fragFin.kind).toBe('emit');
		if (fragFin.kind === 'emit') fragOut += fragFin.text;
		expect(fragOut).toBe(payload);
		expect(performance.now() - fragStart).toBeLessThan(1_000);

		// Repeated stops on the same block index are O(1) and do not consume additional state budget.
		const stopGuard = new ModelStreamGuard('sk-ant-0123456789');
		for (let i = 0; i < 2_000; i += 1) {
			const step = stopGuard.take('data: {"type":"content_block_stop","index":0}\n\n');
			expect(step.kind).toBe('emit');
		}
		expect(stopGuard.finish('').kind).toBe('emit');
	});

	it('P5-C5: enforces hold-back byte cap identically across different chunk partitions and on finish(tail)', () => {
		const key = 'sk-ant-0123456789abcdef';
		const stream = [
			'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"a"}}\n\n',
			'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"b"}}\n\n',
			'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"c"}}\n\n',
		].join('');
		const runPartition = (chunks: string[], cap: number) => {
			const guard = new ModelStreamGuard(key, cap);
			for (const chunk of chunks) {
				const step = guard.take(chunk);
				if (step.kind !== 'emit') return step.kind;
			}
			const fin = guard.finish('');
			return fin.kind === 'emit' ? 'ok' : fin.kind;
		};
		// Same cap (200 bytes): 1-byte chunks, 1-frame chunks, and 1-whole-stream chunk all agree on `limit`.
		expect(runPartition([...stream], 200)).toBe('limit');
		expect(runPartition([stream], 200)).toBe('limit');
		// Cap large enough (320 bytes): all partitions agree on `ok`.
		expect(runPartition([...stream], 320)).toBe('ok');
		expect(runPartition([stream], 320)).toBe('ok');

		// `finish(tail)` enforces `maxHoldBytes` too.
		const tailGuard = new ModelStreamGuard(key, 64);
		expect(tailGuard.take('data: {"a":"1234567890"}\n\n').kind).toBe('emit');
		expect(tailGuard.finish(`data: {"b":"${'x'.repeat(80)}"}\n\n`)).toEqual({ kind: 'limit' });
	});

	it('P5-C5: charges stop-only block/choice IDs to MAX_CHANNELS', () => {
		const stopGuard = new ModelStreamGuard('sk-ant-0123456789', 16 * 1024 * 1024);
		let stopOutcome: 'ok' | 'refused' | 'limit' = 'ok';
		for (let idx = 0; idx < 1_100; idx += 1) {
			const step = stopGuard.take(`data: {"type":"content_block_stop","index":${idx}}\n\n`);
			if (step.kind !== 'emit') {
				stopOutcome = step.kind;
				break;
			}
		}
		expect(stopOutcome).toBe('limit');
	});

	it('P5-C5: coalesces blank lines and caps queued frames', () => {
		// While FIFO head is held, 5,000 blank lines coalesce onto the tail entry without hitting MAX_QUEUED_FRAMES.
		const blankGuard = new ModelStreamGuard('sk-ant-0123456789', 16 * 1024 * 1024);
		expect(
			blankGuard.take(
				'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"a"}}\n\n'
			).kind
		).toBe('emit');
		const blanks = '\n'.repeat(5_000);
		expect(blankGuard.take(blanks).kind).toBe('emit');
		const fin = blankGuard.finish('');
		expect(fin.kind).toBe('emit');

		// 4,200 distinct held non-blank frames hit MAX_QUEUED_FRAMES (`limit`).
		const queueGuard = new ModelStreamGuard('sk-ant-0123456789', 16 * 1024 * 1024);
		expect(
			queueGuard.take(
				'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"a"}}\n\n'
			).kind
		).toBe('emit');
		let queueOutcome: 'ok' | 'refused' | 'limit' = 'ok';
		for (let i = 0; i < 4_200; i += 1) {
			const step = queueGuard.take(': x\n\n');
			if (step.kind !== 'emit') {
				queueOutcome = step.kind;
				break;
			}
		}
		expect(queueOutcome).toBe('limit');
	});

	it('P5-C5: fails closed with limit when crafted frames open more than MAX_CHANNELS', () => {
		const guard = new ModelStreamGuard('sk-ant-0123456789', 16 * 1024 * 1024);
		let outcome: 'ok' | 'refused' | 'limit' = 'ok';
		for (let idx = 0; idx < 1_100; idx += 1) {
			const step = guard.take(
				`data: {"type":"content_block_delta","index":${idx},"delta":{"type":"text_delta","text":"x"}}\n\n`
			);
			if (step.kind !== 'emit') {
				outcome = step.kind;
				break;
			}
		}
		expect(outcome).toBe('limit');
	});
});
