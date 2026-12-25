/** @fileoverview renderCommandResult shows the reasoning of a result that states no confidence. */
import { describe, expect, it } from 'vitest';
import { WebAdapter } from '../src/index.js';

const reasoning = 'Skipped two archived projects';

describe('renderCommandResult reasoning', () => {
	it('shows the reasoning beside a confidence', () => {
		const html = WebAdapter.renderCommandResult({
			success: true,
			data: { count: 3 },
			confidence: 0.9,
			reasoning,
		});
		expect(html).toContain(reasoning);
	});

	it('shows the reasoning of a result without a confidence', () => {
		const html = WebAdapter.renderCommandResult({ success: true, data: { count: 3 }, reasoning });
		expect(html).toContain(reasoning);
	});

	it('writes the reasoning escaped, between the error and the warnings', () => {
		const error = { code: 'E', message: 'Failed' };
		const warnings = [{ message: 'Careful' }];
		const html = WebAdapter.renderCommandResult({
			success: false,
			error,
			reasoning: '<b>Skipped</b>',
			warnings,
		});
		expect(html).toBe(
			[
				WebAdapter.renderCommandError(error),
				'<pre><span style="color: var(--afd-muted, #6b7280);">&lt;b&gt;Skipped&lt;/b&gt;</span></pre>',
				WebAdapter.renderWarnings(warnings),
			].join('\n')
		);
	});

	it('adds no section for an empty reasoning', () => {
		expect(WebAdapter.renderCommandResult({ success: true, data: 1, reasoning: '' })).toBe(
			'<pre>1</pre>'
		);
	});
});
