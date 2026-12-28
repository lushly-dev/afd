import { Writable } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ScenarioResult, TestReport } from '../types/report.js';
import {
	createJsonReporter,
	createReporter,
	createVerboseReporter,
	supportsColor,
	TerminalReporter,
} from './reporter.js';

// ═══════════════════════════════════════════════════════════════════════════════
// Test Helpers
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * Capture output from a reporter into a string array.
 */
function createCaptureStream(): { stream: NodeJS.WritableStream; lines: string[] } {
	const lines: string[] = [];
	const stream = new Writable({
		write(chunk, _encoding, callback) {
			lines.push(chunk.toString());
			callback();
		},
	});
	return { stream, lines };
}

function makeScenarioResult(overrides?: Partial<ScenarioResult>): ScenarioResult {
	return {
		scenarioPath: 'test.yaml',
		jobName: 'test-job',
		jobDescription: 'Test scenario description',
		outcome: 'pass',
		durationMs: 150,
		stepResults: [
			{
				stepId: 'step-1',
				command: 'test-cmd',
				outcome: 'pass',
				durationMs: 100,
				assertions: [
					{
						path: 'success',
						matcher: 'equals',
						passed: true,
						expected: true,
						actual: true,
						description: 'success is true',
					},
				],
			},
		],
		passedSteps: 1,
		failedSteps: 0,
		skippedSteps: 0,
		startedAt: new Date('2024-01-01'),
		completedAt: new Date('2024-01-01'),
		...overrides,
	};
}

function makeFailedResult(): ScenarioResult {
	return makeScenarioResult({
		outcome: 'fail',
		passedSteps: 0,
		failedSteps: 1,
		stepResults: [
			{
				stepId: 'step-1',
				command: 'fail-cmd',
				outcome: 'fail',
				durationMs: 50,
				assertions: [
					{
						path: 'success',
						matcher: 'equals',
						passed: false,
						expected: true,
						actual: false,
						description: 'success should be true',
					},
				],
				error: {
					type: 'expectation_mismatch',
					message: 'Expected success to be true',
				},
			},
		],
	});
}

// ═══════════════════════════════════════════════════════════════════════════════
// TerminalReporter - JSON format
// ═══════════════════════════════════════════════════════════════════════════════

describe('TerminalReporter - JSON format', () => {
	it('outputs valid JSON for single scenario', () => {
		const { stream, lines } = createCaptureStream();
		const reporter = new TerminalReporter({ format: 'json', output: stream });

		reporter.reportScenario(makeScenarioResult());

		const output = lines.join('');
		const parsed = JSON.parse(output);
		expect(parsed.jobName).toBe('test-job');
		expect(parsed.outcome).toBe('pass');
	});

	it('outputs valid JSON array for multiple scenarios', () => {
		const { stream, lines } = createCaptureStream();
		const reporter = new TerminalReporter({ format: 'json', output: stream });

		reporter.reportAll([makeScenarioResult(), makeFailedResult()]);

		const output = lines.join('');
		const parsed = JSON.parse(output);
		expect(Array.isArray(parsed)).toBe(true);
		expect(parsed).toHaveLength(2);
	});

	it('outputs valid JSON for test report', () => {
		const { stream, lines } = createCaptureStream();
		const reporter = new TerminalReporter({ format: 'json', output: stream });

		const report: TestReport = {
			title: 'Test Suite',
			durationMs: 300,
			scenarios: [makeScenarioResult()],
			summary: {
				totalScenarios: 1,
				passedScenarios: 1,
				failedScenarios: 0,
				errorScenarios: 0,
				skippedScenarios: 0,
				totalSteps: 1,
				passedSteps: 1,
				failedSteps: 0,
				skippedSteps: 0,
				passRate: 1.0,
			},
			generatedAt: new Date('2024-01-01'),
		};

		reporter.reportTestReport(report);

		const output = lines.join('');
		const parsed = JSON.parse(output);
		expect(parsed.title).toBe('Test Suite');
	});

	it('does not output step progress in JSON mode', () => {
		const { stream, lines } = createCaptureStream();
		const reporter = new TerminalReporter({ format: 'json', output: stream });

		const stepResult = makeScenarioResult().stepResults[0];
		if (!stepResult) throw new Error('Test setup error');
		reporter.reportStepProgress(
			{ command: 'test-cmd', expect: { success: true } },
			stepResult,
			0,
			1
		);

		expect(lines).toHaveLength(0);
	});

	it('does not output scenario start in JSON mode', () => {
		const { stream, lines } = createCaptureStream();
		const reporter = new TerminalReporter({ format: 'json', output: stream });

		reporter.reportScenarioStart('test-job', 'description');

		expect(lines).toHaveLength(0);
	});

	const allDelAndC1 = Array.from({ length: 0x9f - 0x7f + 1 }, (_, i) =>
		String.fromCharCode(0x7f + i)
	).join('');
	const csiPayload = `~before\x7f\x9b31mred\x9d0;title\x9cafter\u00a0✓`;
	const nestedPayload = {
		'key\x9b1A': 'val\x7f\x80\x9f',
		allControls: allDelAndC1,
	};

	const hasRawDelOrC1 = (text: string): boolean => {
		for (let i = 0; i < text.length; i++) {
			const code = text.charCodeAt(i);
			if (code >= 0x7f && code <= 0x9f) return true;
		}
		return false;
	};

	it.each([
		[
			'reportScenario',
			(reporter: TerminalReporter, scenario: ScenarioResult): unknown => {
				reporter.reportScenario(scenario);
				return scenario;
			},
		],
		[
			'reportAll',
			(reporter: TerminalReporter, scenario: ScenarioResult): unknown => {
				const input = [scenario];
				reporter.reportAll(input);
				return input;
			},
		],
		[
			'reportTestReport',
			(reporter: TerminalReporter, scenario: ScenarioResult): unknown => {
				const report: TestReport = {
					title: `Suite ${csiPayload}`,
					durationMs: 300,
					scenarios: [scenario],
					summary: {
						totalScenarios: 1,
						passedScenarios: 0,
						failedScenarios: 1,
						errorScenarios: 0,
						skippedScenarios: 0,
						totalSteps: 1,
						passedSteps: 0,
						failedSteps: 1,
						skippedSteps: 0,
						passRate: 0,
					},
					generatedAt: new Date('2024-01-01'),
				};
				reporter.reportTestReport(report);
				return report;
			},
		],
	])(
		'escapes DEL and C1 controls in %s while preserving exact JSON.parse round trips',
		(methodName, invoke) => {
			const scenarioWithControls = makeScenarioResult({
				jobName: `job-${csiPayload}`,
				jobDescription: allDelAndC1,
				stepResults: [
					{
						stepId: 'step-1',
						command: 'test-cmd',
						outcome: 'fail',
						durationMs: 100,
						assertions: [
							{
								path: 'data',
								matcher: 'equals',
								passed: false,
								expected: 'clean',
								actual: nestedPayload,
								description: `mismatch ${csiPayload}`,
							},
						],
						error: {
							type: 'expectation_mismatch',
							message: `error ${csiPayload}`,
						},
					},
				],
				passedSteps: 0,
				failedSteps: 1,
				outcome: 'fail',
			});

			const { stream, lines } = createCaptureStream();
			const reporter = new TerminalReporter({ format: 'json', output: stream });

			const expected = invoke(reporter, scenarioWithControls);

			const raw = lines.join('');
			expect(hasRawDelOrC1(raw), `${methodName} emitted raw DEL/C1 bytes`).toBe(false);
			for (let code = 0x7f; code <= 0x9f; code++) {
				const escaped = `\\u${code.toString(16).padStart(4, '0')}`;
				expect(raw, `${methodName} missing ${escaped}`).toContain(escaped);
			}
			expect(raw, `${methodName} over-escaped ~ (0x7e)`).toContain('~before');
			expect(raw, `${methodName} over-escaped NBSP (0xa0) or ✓`).toContain('after\u00a0✓');

			expect(JSON.parse(raw)).toEqual(JSON.parse(JSON.stringify(expected)));
		}
	);
});

// ═══════════════════════════════════════════════════════════════════════════════
// TerminalReporter - Human format
// ═══════════════════════════════════════════════════════════════════════════════

describe('TerminalReporter - Human format', () => {
	it('shows pass icon for passing scenario', () => {
		const { stream, lines } = createCaptureStream();
		const reporter = new TerminalReporter({ format: 'human', colors: false, output: stream });

		reporter.reportScenario(makeScenarioResult());

		const output = lines.join('');
		expect(output).toContain('✓');
		expect(output).toContain('test-job');
		expect(output).toContain('1 passed');
	});

	it('shows fail icon and details for failing scenario', () => {
		const { stream, lines } = createCaptureStream();
		const reporter = new TerminalReporter({ format: 'human', colors: false, output: stream });

		reporter.reportScenario(makeFailedResult());

		const output = lines.join('');
		expect(output).toContain('✗');
		expect(output).toContain('1 failed');
		expect(output).toContain('Failed steps:');
		expect(output).toContain('fail-cmd');
	});

	it('shows description when present', () => {
		const { stream, lines } = createCaptureStream();
		const reporter = new TerminalReporter({ format: 'human', colors: false, output: stream });

		reporter.reportScenario(makeScenarioResult({ jobDescription: 'My test description' }));

		const output = lines.join('');
		expect(output).toContain('My test description');
	});

	it('verbose mode shows all step details', () => {
		const { stream, lines } = createCaptureStream();
		const reporter = new TerminalReporter({
			format: 'human',
			colors: false,
			verbose: true,
			output: stream,
		});

		reporter.reportScenario(makeScenarioResult());

		const output = lines.join('');
		expect(output).toContain('test-cmd');
		expect(output).toContain('success is true');
	});

	it('verbose mode shows step error messages', () => {
		const { stream, lines } = createCaptureStream();
		const reporter = new TerminalReporter({ output: stream, colors: false, verbose: true });

		reporter.reportScenario(
			makeScenarioResult({
				outcome: 'error',
				passedSteps: 0,
				failedSteps: 1,
				stepResults: [
					{
						stepId: 'step-1',
						command: 'db-connect',
						outcome: 'error',
						durationMs: 5,
						assertions: [],
						error: { type: 'command_failed', message: 'Database connection refused' },
					},
				],
			})
		);

		expect(lines.join('')).toContain('Database connection refused');
	});

	it('verbose step progress shows assertions', () => {
		const { stream, lines } = createCaptureStream();
		const reporter = new TerminalReporter({
			format: 'human',
			colors: false,
			verbose: true,
			output: stream,
		});

		const step = makeScenarioResult().stepResults[0];
		if (!step) throw new Error('Test setup error');
		reporter.reportStepProgress({ command: 'test-cmd', expect: { success: true } }, step, 0, 1);

		const output = lines.join('');
		expect(output).toContain('[1/1]');
		expect(output).toContain('test-cmd');
		expect(output).toContain('success is true');
	});

	it('non-verbose step progress shows failed assertions', () => {
		const { stream, lines } = createCaptureStream();
		const reporter = new TerminalReporter({
			format: 'human',
			colors: false,
			verbose: false,
			output: stream,
		});

		const failStep = makeFailedResult().stepResults[0];
		if (!failStep) throw new Error('Test setup error');
		reporter.reportStepProgress({ command: 'fail-cmd', expect: { success: true } }, failStep, 0, 1);

		const output = lines.join('');
		expect(output).toContain('✗');
		expect(output).toContain('Error:');
	});

	it('summary shows total pass/fail counts', () => {
		const { stream, lines } = createCaptureStream();
		const reporter = new TerminalReporter({ format: 'human', colors: false, output: stream });

		reporter.reportAll([makeScenarioResult(), makeScenarioResult()]);

		const output = lines.join('');
		expect(output).toContain('2 passed');
		expect(output).toContain('0 failed');
		expect(output).toContain('All scenarios passed!');
	});

	it('summary shows failure message when some fail', () => {
		const { stream, lines } = createCaptureStream();
		const reporter = new TerminalReporter({ format: 'human', colors: false, output: stream });

		reporter.reportAll([makeScenarioResult(), makeFailedResult()]);

		const output = lines.join('');
		expect(output).toContain('1 failed');
		expect(output).toContain('scenario(s) failed');
	});

	it('scenario start outputs job name', () => {
		const { stream, lines } = createCaptureStream();
		const reporter = new TerminalReporter({ format: 'human', colors: false, output: stream });

		reporter.reportScenarioStart('my-job', 'My job description');

		const output = lines.join('');
		expect(output).toContain('my-job');
		expect(output).toContain('My job description');
	});
});

// ═══════════════════════════════════════════════════════════════════════════════
// Duration formatting
// ═══════════════════════════════════════════════════════════════════════════════

describe('TerminalReporter - duration formatting', () => {
	it('formats milliseconds', () => {
		const { stream, lines } = createCaptureStream();
		const reporter = new TerminalReporter({ format: 'human', colors: false, output: stream });

		reporter.reportScenario(makeScenarioResult({ durationMs: 500 }));

		const output = lines.join('');
		expect(output).toContain('500ms');
	});

	it('formats seconds', () => {
		const { stream, lines } = createCaptureStream();
		const reporter = new TerminalReporter({ format: 'human', colors: false, output: stream });

		reporter.reportScenario(makeScenarioResult({ durationMs: 2500 }));

		const output = lines.join('');
		expect(output).toContain('2.5s');
	});

	it('formats minutes', () => {
		const { stream, lines } = createCaptureStream();
		const reporter = new TerminalReporter({ format: 'human', colors: false, output: stream });

		reporter.reportScenario(makeScenarioResult({ durationMs: 90000 }));

		const output = lines.join('');
		expect(output).toContain('1.5m');
	});
});

// ═══════════════════════════════════════════════════════════════════════════════
// Outcome icons
// ═══════════════════════════════════════════════════════════════════════════════

describe('TerminalReporter - outcome icons', () => {
	it.each([
		['pass', '✓'],
		['fail', '✗'],
		['error', '⚠'],
		['skip', '○'],
		['partial', '◐'],
	])('shows correct icon for %s outcome', (outcome, icon) => {
		const { stream, lines } = createCaptureStream();
		const reporter = new TerminalReporter({ format: 'human', colors: false, output: stream });

		reporter.reportScenario(makeScenarioResult({ outcome: outcome as ScenarioResult['outcome'] }));

		const output = lines.join('');
		expect(output).toContain(icon);
	});
});

// ═══════════════════════════════════════════════════════════════════════════════
// Factory functions
// ═══════════════════════════════════════════════════════════════════════════════

describe('Factory functions', () => {
	it('createReporter creates default reporter', () => {
		const reporter = createReporter();
		expect(reporter).toBeInstanceOf(TerminalReporter);
	});

	it('createJsonReporter creates JSON reporter', () => {
		const { stream, lines } = createCaptureStream();
		const reporter = createJsonReporter(stream);

		reporter.reportScenario(makeScenarioResult());

		const output = lines.join('');
		const parsed = JSON.parse(output);
		expect(parsed.outcome).toBe('pass');
	});

	it('createVerboseReporter creates verbose human reporter', () => {
		const { stream, lines } = createCaptureStream();
		const reporter = createVerboseReporter(stream);

		reporter.reportScenario(makeScenarioResult());

		const output = lines.join('');
		// Verbose shows step details
		expect(output).toContain('test-cmd');
	});
});

// ═══════════════════════════════════════════════════════════════════════════════
// Test report with summary
// ═══════════════════════════════════════════════════════════════════════════════

describe('TerminalReporter - reportTestReport (human)', () => {
	it('shows title and summary', () => {
		const { stream, lines } = createCaptureStream();
		const reporter = new TerminalReporter({ format: 'human', colors: false, output: stream });

		const report: TestReport = {
			title: 'Integration Tests',
			durationMs: 5000,
			scenarios: [makeScenarioResult(), makeFailedResult()],
			summary: {
				totalScenarios: 2,
				passedScenarios: 1,
				failedScenarios: 1,
				errorScenarios: 0,
				skippedScenarios: 0,
				totalSteps: 2,
				passedSteps: 1,
				failedSteps: 1,
				skippedSteps: 0,
				passRate: 0.5,
			},
			generatedAt: new Date('2024-01-01'),
		};

		reporter.reportTestReport(report);

		const output = lines.join('');
		expect(output).toContain('Integration Tests');
		expect(output).toContain('Summary');
		expect(output).toContain('1 passed');
		expect(output).toContain('1 failed');
		expect(output).toContain('50.0%');
		expect(output).toContain('scenario(s) failed');
	});

	it('shows all passed message when no failures', () => {
		const { stream, lines } = createCaptureStream();
		const reporter = new TerminalReporter({ format: 'human', colors: false, output: stream });

		const report: TestReport = {
			title: 'All Green',
			durationMs: 1000,
			scenarios: [makeScenarioResult()],
			summary: {
				totalScenarios: 1,
				passedScenarios: 1,
				failedScenarios: 0,
				errorScenarios: 0,
				skippedScenarios: 0,
				totalSteps: 1,
				passedSteps: 1,
				failedSteps: 0,
				skippedSteps: 0,
				passRate: 1.0,
			},
			generatedAt: new Date('2024-01-01'),
		};

		reporter.reportTestReport(report);

		const output = lines.join('');
		expect(output).toContain('All scenarios passed!');
	});

	it('does not report a run of errored scenarios as passed', () => {
		const { stream, lines } = createCaptureStream();
		const reporter = new TerminalReporter({ format: 'human', colors: false, output: stream });
		const errored = makeScenarioResult({
			outcome: 'error',
			stepResults: [],
			passedSteps: 0,
			error: { type: 'fixture_failed', message: "Fixture command 'todo-create' failed" },
		});

		reporter.reportTestReport({
			title: 'Errors only',
			durationMs: 10,
			scenarios: [errored],
			summary: {
				totalScenarios: 1,
				passedScenarios: 0,
				failedScenarios: 0,
				errorScenarios: 1,
				skippedScenarios: 0,
				totalSteps: 0,
				passedSteps: 0,
				failedSteps: 0,
				skippedSteps: 0,
				passRate: 0,
			},
			generatedAt: new Date('2024-01-01'),
		});

		const output = lines.join('');
		expect(output).not.toContain('All scenarios passed!');
		expect(output).toContain('1 scenario(s) failed');
		expect(output).toContain("Error (fixture_failed): Fixture command 'todo-create' failed");
	});
});

// ═══════════════════════════════════════════════════════════════════════════════
// Color default (#909)
// ═══════════════════════════════════════════════════════════════════════════════

const ANSI = '\u001b[';

describe('supportsColor', () => {
	const terminal = Object.assign(new Writable(), { isTTY: true });
	const pipe = new Writable();

	it('colors a terminal and not a pipe', () => {
		expect(supportsColor(terminal, {})).toBe(true);
		expect(supportsColor(pipe, {})).toBe(false);
	});

	it('turns color off for a terminal when NO_COLOR is set, but not when it is empty', () => {
		expect(supportsColor(terminal, { NO_COLOR: '1' })).toBe(false);
		expect(supportsColor(terminal, { NO_COLOR: '' })).toBe(true);
	});

	it('lets FORCE_COLOR decide over the stream and NO_COLOR', () => {
		expect(supportsColor(pipe, { FORCE_COLOR: '1' })).toBe(true);
		expect(supportsColor(pipe, { FORCE_COLOR: '' })).toBe(true);
		expect(supportsColor(pipe, { FORCE_COLOR: '1', NO_COLOR: '1' })).toBe(true);
		expect(supportsColor(terminal, { FORCE_COLOR: '0' })).toBe(false);
		expect(supportsColor(terminal, { FORCE_COLOR: 'false' })).toBe(false);
		expect(supportsColor(pipe, { FORCE_COLOR: 'true' })).toBe(true);
		expect(supportsColor(pipe, { FORCE_COLOR: '3' })).toBe(true);
	});

	it('defers to the stream for a FORCE_COLOR chalk does not read, and treats TERM=dumb as plain', () => {
		expect(supportsColor(pipe, { FORCE_COLOR: 'yes' })).toBe(false);
		expect(supportsColor(terminal, { FORCE_COLOR: 'yes' })).toBe(true);
		expect(supportsColor(terminal, { TERM: 'dumb' })).toBe(false);
		expect(supportsColor(terminal, { TERM: 'dumb', FORCE_COLOR: '1' })).toBe(true);
	});
});

describe('TerminalReporter - color default', () => {
	afterEach(() => {
		vi.unstubAllEnvs();
	});

	it('writes no ANSI codes to a stream that is not a terminal', () => {
		vi.stubEnv('FORCE_COLOR', undefined);
		vi.stubEnv('NO_COLOR', undefined);
		const { stream, lines } = createCaptureStream();
		new TerminalReporter({ format: 'human', output: stream }).reportScenario(makeScenarioResult());

		expect(lines.join('')).toContain('1 passed');
		expect(lines.join('')).not.toContain(ANSI);
	});

	it('colors a terminal stream, and colors: false still turns it off', () => {
		vi.stubEnv('FORCE_COLOR', undefined);
		vi.stubEnv('NO_COLOR', undefined);
		vi.stubEnv('TERM', 'xterm-256color');
		const colored = createCaptureStream();
		Object.assign(colored.stream, { isTTY: true });
		new TerminalReporter({ format: 'human', output: colored.stream }).reportScenario(
			makeScenarioResult()
		);
		expect(colored.lines.join('')).toContain(ANSI);

		const plain = createCaptureStream();
		Object.assign(plain.stream, { isTTY: true });
		new TerminalReporter({ format: 'human', colors: false, output: plain.stream }).reportScenario(
			makeScenarioResult()
		);
		expect(plain.lines.join('')).not.toContain(ANSI);
	});

	it('colors any stream when colors is true', () => {
		const { stream, lines } = createCaptureStream();
		new TerminalReporter({ format: 'human', colors: true, output: stream }).reportScenario(
			makeScenarioResult()
		);

		expect(lines.join('')).toContain(ANSI);
	});
});
