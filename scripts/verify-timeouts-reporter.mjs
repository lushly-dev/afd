// Vitest 5 calls onTestRunEnd before grading coverage and closing the runner.
// Keep timeout failures nonzero and distinct so a later failure (exit 1) wins.
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { readAttempt, TIMEOUT_EXIT } from './verify-timeouts.mjs';

export default class TimeoutReporter {
	onTestRunStart(specs) {
		this.files = new Set(specs.map((spec) => resolve(spec.moduleId)));
		this.cleanStart = !process.exitCode;
	}

	onProcessTimeout() {
		process.exitCode = 1;
	}

	onTestRunEnd(modules, errors, reason) {
		const write = (data) =>
			writeFileSync(process.env.AFD_VITEST_REPORT, JSON.stringify(data), { flag: 'wx' });
		if (!this.cleanStart || errors.length || !modules.length || modules.length !== this.files.size)
			return;
		for (const module of modules) if (!this.files.delete(resolve(module.moduleId))) return;
		if (reason === 'passed' && !process.env.AFD_VITEST_RERUN) {
			write({ passed: true });
			return;
		}
		const report = [];
		for (const module of modules) {
			const file = resolve(module.moduleId);
			for (const suite of [module, ...module.children.allSuites()]) {
				if (suite.errors().length || !['passed', 'failed', 'skipped'].includes(suite.state()))
					return;
				const failed = Array.from(suite.children.allTests('failed')).length > 0;
				if (failed !== (suite.state() === 'failed')) return;
			}
			const tests = [];
			for (const test of module.children.allTests()) {
				const { state, errors = [] } = test.result();
				const diagnostic = test.diagnostic();
				if (diagnostic?.retryCount || diagnostic?.repeatCount) return;
				tests.push({
					id: test.id,
					name: test.fullName,
					state,
					ms: diagnostic?.duration,
					declaredSkip: test.options.mode === 'skip',
					limit: test.options.timeout,
					errors: errors.map(({ name, message }) => ({ name, message })),
				});
			}
			report.push({ dir: process.cwd(), file, tests });
		}
		if (reason === 'failed' && process.exitCode === 1) {
			let pending;
			try {
				pending = readAttempt(TIMEOUT_EXIT, report);
			} catch {
				// Leave the ordinary Vitest failure and its diagnostics intact.
				return;
			}
			write(pending);
			process.exitCode = TIMEOUT_EXIT;
		} else if (reason === 'passed') write(report);
	}
}
