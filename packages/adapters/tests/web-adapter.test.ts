import { describe, expect, it } from 'vitest';
import { StatusType } from '../src/css-variables.js';
import { escapeHtml, styledSpan } from '../src/utils.js';
import { WebAdapter } from '../src/web-adapter.js';

describe('escapeHtml', () => {
	it('escapes HTML special characters', () => {
		expect(escapeHtml('<script>alert("xss")</script>')).toBe(
			'&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;'
		);
	});

	it('escapes ampersands', () => {
		expect(escapeHtml('foo & bar')).toBe('foo &amp; bar');
	});

	it('handles non-string input', () => {
		expect(escapeHtml(123)).toBe('123');
		expect(escapeHtml(null)).toBe('null');
		expect(escapeHtml(undefined)).toBe('undefined');
	});

	it('escapes the string form of non-string values', () => {
		const markup = { toString: () => '<img src=x onerror="alert(1)">' };
		expect(escapeHtml(markup)).toBe('&lt;img src=x onerror=&quot;alert(1)&quot;&gt;');
		expect(escapeHtml(new Error('<b>boom</b>'))).toBe('Error: &lt;b&gt;boom&lt;/b&gt;');
		expect(escapeHtml(['<a>', '&'])).toBe('&lt;a&gt;,&amp;');
	});

	it("escapes single quotes so values are safe in '...' attributes", () => {
		expect(escapeHtml("it's")).toBe('it&#39;s');
		expect(`<div title='${escapeHtml("x' onmouseover='alert(1)")}'>`).toBe(
			"<div title='x&#39; onmouseover=&#39;alert(1)'>"
		);
	});
});

describe('styledSpan', () => {
	it('creates span with color from CSS variable', () => {
		const result = styledSpan('hello', StatusType.SUCCESS);
		expect(result).toContain('var(--afd-success');
		expect(result).toContain('hello');
	});

	it('adds bold style when requested', () => {
		const result = styledSpan('bold text', StatusType.NEUTRAL, true);
		expect(result).toContain('font-weight: bold');
	});

	it('falls back to inherit for an unknown status', () => {
		const result = styledSpan('text', 'unknown' as typeof StatusType.NEUTRAL);
		expect(result).toContain('color: inherit');
	});
});

describe('WebAdapter', () => {
	describe('renderPackageResults', () => {
		it('renders package results with colors', () => {
			const data = {
				packages: [
					{ name: 'core', passed: true },
					{ name: 'cli', passed: false, stderr: 'error message' },
				],
				total: 2,
				passed: 1,
				failed: 1,
				success: false,
			};

			const result = WebAdapter.renderPackageResults(data);

			// Note: > is escaped to &gt; by escapeHtml
			expect(result).toContain('&gt; core');
			expect(result).toContain('[PASS]');
			expect(result).toContain('&gt; cli');
			expect(result).toContain('[FAIL]');
			expect(result).toContain('1 passed');
			expect(result).toContain('1 failed');
		});

		it('handles empty packages', () => {
			const result = WebAdapter.renderPackageResults({
				packages: [],
				total: 0,
				passed: 0,
				failed: 0,
				success: true,
			});

			expect(result).toContain('Processing 0 package(s)');
		});

		it('handles missing data gracefully', () => {
			const result = WebAdapter.renderPackageResults(
				null as unknown as Parameters<typeof WebAdapter.renderPackageResults>[0]
			);
			expect(result).toBe('<pre>No results</pre>');
		});

		it('respects maxOutputLength option', () => {
			const data = {
				packages: [{ name: 'test', passed: false, stderr: 'a'.repeat(1000) }],
				total: 1,
				passed: 0,
				failed: 1,
				success: false,
			};

			const result = WebAdapter.renderPackageResults(data, { maxOutputLength: 50 });
			expect(result).toContain('...');
		});
	});

	describe('renderError', () => {
		it('renders error with red color', () => {
			const result = WebAdapter.renderError('Something went wrong');
			expect(result).toContain('Error: Something went wrong');
			expect(result).toContain('--afd-error');
		});
	});

	describe('renderResult', () => {
		it('auto-detects package results', () => {
			const result = WebAdapter.renderResult({
				success: true,
				data: {
					packages: [{ name: 'foo', passed: true }],
					total: 1,
					passed: 1,
					failed: 0,
				},
			});

			expect(result).toContain('[PASS]');
		});

		it('renders error for failed results', () => {
			const result = WebAdapter.renderResult({
				success: false,
				error: { message: 'Failed to connect' },
			});

			expect(result).toContain('Error: Failed to connect');
		});
	});

	describe('renderCommandError', () => {
		it('renders error code and message', () => {
			const result = WebAdapter.renderCommandError({
				code: 'NOT_FOUND',
				message: 'Todo not found',
			});

			expect(result).toContain('[NOT_FOUND]');
			expect(result).toContain('Todo not found');
			expect(result).toContain('--afd-error');
		});

		it('renders suggestion when provided', () => {
			const result = WebAdapter.renderCommandError({
				code: 'NOT_FOUND',
				message: 'Todo not found',
				suggestion: 'Check the ID and try again',
			});

			expect(result).toContain('Suggestion:');
			expect(result).toContain('Check the ID and try again');
			expect(result).toContain('--afd-info');
		});

		it('renders details when provided', () => {
			const result = WebAdapter.renderCommandError({
				code: 'VALIDATION_ERROR',
				message: 'Invalid input',
				details: { field: 'title' },
			});

			expect(result).toContain('Details:');
			expect(result).toContain('title');
		});

		it('escapes HTML in error messages', () => {
			const result = WebAdapter.renderCommandError({
				code: 'XSS',
				message: '<script>alert("xss")</script>',
			});

			expect(result).not.toContain('<script>');
			expect(result).toContain('&lt;script&gt;');
		});
	});

	describe('renderConfidence', () => {
		it('renders high confidence in green', () => {
			const result = WebAdapter.renderConfidence(0.95);

			expect(result).toContain('95%');
			expect(result).toContain('--afd-success');
		});

		it('renders medium confidence in yellow', () => {
			const result = WebAdapter.renderConfidence(0.6);

			expect(result).toContain('60%');
			expect(result).toContain('--afd-warning');
		});

		it('renders low confidence in red', () => {
			const result = WebAdapter.renderConfidence(0.3);

			expect(result).toContain('30%');
			expect(result).toContain('--afd-error');
		});

		it('renders reasoning when provided', () => {
			const result = WebAdapter.renderConfidence(0.85, 'Cache hit, data is fresh');

			expect(result).toContain('85%');
			expect(result).toContain('Cache hit, data is fresh');
		});

		it('renders progress bar characters', () => {
			const result = WebAdapter.renderConfidence(0.5);

			// Should contain both filled and empty bar chars
			expect(result).toContain('\u2588');
			expect(result).toContain('\u2591');
		});

		it.each([
			[1.5, '100%', '\u2588'.repeat(20)],
			[-0.5, '0%', '\u2591'.repeat(20)],
			[Number.NaN, '0%', '\u2591'.repeat(20)],
			[Number.POSITIVE_INFINITY, '0%', '\u2591'.repeat(20)],
		])('clamps the out-of-range confidence %d instead of throwing', (value, pct, bar) => {
			const result = WebAdapter.renderConfidence(value);

			expect(result).toContain(pct);
			expect(result).toContain(bar);
		});

		it('renders a result with an out-of-range confidence', () => {
			expect(() =>
				WebAdapter.renderCommandResult({ success: true, data: 1, confidence: 2 })
			).not.toThrow();
		});
	});

	describe('renderResult JSON fallback', () => {
		it('escapes quotes in JSON data', () => {
			expect(WebAdapter.renderResult({ success: true, data: { note: "<it's>" } })).toContain(
				'&quot;note&quot;: &quot;&lt;it&#39;s&gt;&quot;'
			);
		});
	});

	describe('renderWarning', () => {
		it('escapes the message', () => {
			expect(WebAdapter.renderWarning("<i>it's</i>")).toContain(
				'Warning: &lt;i&gt;it&#39;s&lt;/i&gt;'
			);
		});
	});

	describe('renderWarnings', () => {
		it('renders warning list', () => {
			const result = WebAdapter.renderWarnings([
				{ message: 'Rate limit approaching' },
				{ code: 'STALE', message: 'Data may be outdated' },
			]);

			expect(result).toContain('2 warning(s)');
			expect(result).toContain('Rate limit approaching');
			expect(result).toContain('[STALE]');
			expect(result).toContain('Data may be outdated');
			expect(result).toContain('--afd-warning');
		});

		it('returns empty string for no warnings', () => {
			const result = WebAdapter.renderWarnings([]);
			expect(result).toBe('');
		});
	});

	describe('renderPipelineSteps', () => {
		it('renders successful pipeline', () => {
			const result = WebAdapter.renderPipelineSteps([
				{ index: 0, command: 'user-get', status: 'success', executionTimeMs: 1.5 },
				{
					index: 1,
					command: 'order-list',
					alias: 'orders',
					status: 'success',
					executionTimeMs: 3.2,
				},
			]);

			expect(result).toContain('Pipeline: 2 steps');
			expect(result).toContain('user-get');
			expect(result).toContain('order-list');
			expect(result).toContain('(orders)');
			expect(result).toContain('1.5ms');
			expect(result).toContain('3.2ms');
			expect(result).toContain('2 passed');
		});

		it('renders failed step with error', () => {
			const result = WebAdapter.renderPipelineSteps([
				{ index: 0, command: 'user-get', status: 'success', executionTimeMs: 1.0 },
				{
					index: 1,
					command: 'order-list',
					status: 'failure',
					error: { code: 'NOT_FOUND', message: 'User not found' },
				},
				{ index: 2, command: 'order-total', status: 'skipped' },
			]);

			expect(result).toContain('1 passed');
			expect(result).toContain('1 failed');
			expect(result).toContain('1 skipped');
			expect(result).toContain('User not found');
		});

		it('renders empty pipeline', () => {
			const result = WebAdapter.renderPipelineSteps([]);
			expect(result).toBe('<pre>No pipeline steps</pre>');
		});
	});

	describe('renderCommandResult', () => {
		it('renders full successful result with metadata', () => {
			const result = WebAdapter.renderCommandResult({
				success: true,
				data: { id: '123', title: 'Test' },
				confidence: 0.92,
				reasoning: 'Fresh data from database',
				warnings: [{ message: 'Rate limit at 80%' }],
			});

			expect(result).toContain('123');
			expect(result).toContain('92%');
			expect(result).toContain('Fresh data from database');
			expect(result).toContain('Rate limit at 80%');
		});

		it('renders failed result with error', () => {
			const result = WebAdapter.renderCommandResult({
				success: false,
				error: {
					code: 'NOT_FOUND',
					message: 'Resource not found',
					suggestion: 'Check the ID',
				},
			});

			expect(result).toContain('[NOT_FOUND]');
			expect(result).toContain('Resource not found');
			expect(result).toContain('Check the ID');
		});

		it('renders minimal result', () => {
			const result = WebAdapter.renderCommandResult({
				success: true,
				data: 'hello',
			});

			expect(result).toContain('hello');
		});

		it('renders sources and alternatives after reasoning and before warnings', () => {
			const html = WebAdapter.renderCommandResult({
				success: true,
				data: { id: '123' },
				confidence: 0.9,
				reasoning: 'Matched by ID',
				sources: [
					{ label: 'Style Guide', url: 'https://example.com/guide?a=1&b=2' },
					{ label: 'Legacy Docs', url: 'http://example.org/docs' },
					{ label: 'Local Cache' },
				],
				alternatives: [
					{ command: 'todo-archive', description: 'Archive instead of deleting' },
					{ command: 'todo-tag', description: 'Mark as deferred' },
				],
				warnings: [{ message: 'Index is rebuilding' }],
			});

			expect(html).toContain('Sources:');
			expect(html).toContain('Style Guide');
			expect(html).toContain(
				'<a href="https://example.com/guide?a=1&amp;b=2" style="color: var(--afd-info, #3b82f6);" rel="noopener noreferrer" target="_blank">https://example.com/guide?a=1&amp;b=2</a>'
			);
			expect(html).toContain(
				'<a href="http://example.org/docs" style="color: var(--afd-info, #3b82f6);" rel="noopener noreferrer" target="_blank">http://example.org/docs</a>'
			);
			expect(html).toContain('Local Cache');
			expect(html).not.toContain('Local Cache (');

			expect(html).toContain('Alternatives:');
			expect(html).toContain('todo-archive');
			expect(html).toContain('Archive instead of deleting');
			expect(html).toContain('todo-tag');
			expect(html).toContain('Mark as deferred');

			const reasoningIdx = html.indexOf('Matched by ID');
			const sourcesIdx = html.indexOf('Sources:');
			const alternativesIdx = html.indexOf('Alternatives:');
			const warningsIdx = html.indexOf('Index is rebuilding');
			expect(reasoningIdx).toBeGreaterThan(-1);
			expect(sourcesIdx).toBeGreaterThan(reasoningIdx);
			expect(alternativesIdx).toBeGreaterThan(sourcesIdx);
			expect(warningsIdx).toBeGreaterThan(alternativesIdx);
		});

		it('renders nothing extra for empty sources and alternatives lists', () => {
			const plain = WebAdapter.renderCommandResult({ success: true, data: 1 });
			const withEmpty = WebAdapter.renderCommandResult({
				success: true,
				data: 1,
				sources: [],
				alternatives: [],
			});

			expect(withEmpty).toBe(plain);
			expect(withEmpty).toBe('<pre>1</pre>');
		});

		it('omits empty or blank source URLs and empty or blank alternative descriptions cleanly', () => {
			const html = WebAdapter.renderCommandResult({
				success: true,
				sources: [
					{ label: 'Empty URL', url: '' },
					{ label: 'Blank URL', url: '   ' },
				],
				alternatives: [
					{ command: 'todo-list', description: '' },
					{ command: 'todo-show', description: '   ' },
				],
			});

			expect(html).not.toContain('<a');
			expect(html).not.toContain('Empty URL (');
			expect(html).not.toContain('Blank URL (');
			expect(html).toContain('Empty URL');
			expect(html).toContain('Blank URL');
			expect(html).toContain('todo-list');
			expect(html).not.toContain('todo-list:');
			expect(html).toContain('todo-show');
			expect(html).not.toContain('todo-show:');
		});

		it('renders AFD core wire Source and Alternative shapes cleanly without undefined', () => {
			const wireResult = {
				success: true,
				data: { id: 'todo-2', title: 'Buy milk', completed: false },
				confidence: 0.92,
				reasoning: 'Created todo "Buy milk"',
				sources: [
					{
						type: 'document',
						id: 'doc-7',
						title: 'Team guidelines',
						url: 'https://example.com/guidelines',
						location: 'section 2',
						accessedAt: '2026-01-01T00:00:00.000Z',
						relevance: 0.8,
					},
					{ type: 'database', id: 'primary-db' },
					{ type: 'api' },
				],
				alternatives: [
					{
						data: { id: 'todo-3', title: 'Buy milk', completed: true },
						reason: 'Could have been created as completed',
						confidence: 0.2,
						label: 'Completed',
					},
					{
						data: { id: 'todo-4' },
						reason: 'Draft without a label',
					},
				],
				warnings: [{ code: 'DUPLICATE_TITLE', message: 'A todo with this title already exists' }],
			};

			const html = WebAdapter.renderCommandResult(
				wireResult as unknown as Parameters<typeof WebAdapter.renderCommandResult>[0]
			);

			expect(html).not.toContain('undefined');
			expect(html).toContain('Team guidelines');
			expect(html).toContain(
				'<a href="https://example.com/guidelines" style="color: var(--afd-info, #3b82f6);" rel="noopener noreferrer" target="_blank">https://example.com/guidelines</a>'
			);
			expect(html).toContain('primary-db');
			expect(html).toContain('  - api');
			expect(html).toContain('  - Completed');
			expect(html).toContain(': Could have been created as completed');
			expect(html).toContain('  - Draft without a label');
			expect(html.indexOf('Sources:')).toBeGreaterThan(html.indexOf('Created todo'));
			expect(html.indexOf('Alternatives:')).toBeGreaterThan(html.indexOf('Sources:'));
			expect(html.indexOf('DUPLICATE_TITLE')).toBeGreaterThan(html.indexOf('Alternatives:'));
		});

		it('renders http(s) source URLs as escaped plain text when links: false', () => {
			const html = WebAdapter.renderCommandResult(
				{
					success: true,
					sources: [
						{ label: 'Style Guide', url: 'https://example.com/guide?a=1&b=2' },
						{ label: 'Legacy', url: 'http://example.org/docs' },
					],
				},
				{ links: false }
			);

			expect(html).not.toContain('<a');
			expect(html).toContain('Style Guide (https://example.com/guide?a=1&amp;b=2)');
			expect(html).toContain('Legacy (http://example.org/docs)');
		});

		it('throws on null or non-object entries in sources and alternatives', () => {
			expect(() =>
				WebAdapter.renderCommandResult({
					success: true,
					sources: [null as unknown as { label: string }],
				})
			).toThrow(TypeError);
			expect(() =>
				WebAdapter.renderCommandResult({
					success: true,
					alternatives: [null as unknown as { command: string; description: string }],
				})
			).toThrow(TypeError);
		});

		it('escapes HTML markup in sources and alternatives', () => {
			const hostile = `<img src=x onerror="alert(1)"><script>'&</script>`;
			const hostileUrl = `https://example.com/" onclick="alert(1)<script>'&`;
			const html = WebAdapter.renderCommandResult({
				success: true,
				sources: [
					{ label: hostile, url: hostileUrl },
					{ label: 'Unsafe', url: `javascript:${hostile}` },
				],
				alternatives: [{ command: hostile, description: hostile }],
			});

			expect(html).not.toContain('<script>');
			expect(html).not.toContain('<img');
			// Verify no tag carries any attribute beyond the adapter's own (escaped values inside quotes stay inert)
			const tags = html.match(/<[^>]*>/g) ?? [];
			for (const tag of tags) {
				const stripped = tag.replace(/="[^"]*"/g, '');
				expect(stripped).not.toMatch(/\son[a-z]+/i);
			}
			expect(html).toContain('&lt;script&gt;&#39;&amp;&lt;/script&gt;');
			expect(html).toContain(
				'href="https://example.com/&quot; onclick=&quot;alert(1)&lt;script&gt;&#39;&amp;"'
			);
		});

		it.each([
			'javascript:alert(1)',
			'JAVASCRIPT:alert(1)',
			'  javascript:alert(1)  ',
			'java\tscript:alert(1)',
			'data:text/html,<script>alert(1)</script>',
			'vbscript:msgbox(1)',
			'file:///etc/passwd',
			'ftp://example.com/file',
			'mailto:user@example.com',
			'//evil.com/path',
			'/relative/path',
			'http:no-slashes',
			'https://',
			'https://example.com/\n<script>',
		])('renders non-http(s) or unsafe source URL %j as escaped text without a link', (url) => {
			const html = WebAdapter.renderCommandResult({
				success: true,
				sources: [{ label: 'Untrusted', url }],
			});

			expect(html).not.toContain('<a');
			expect(html).not.toContain('<script>');
			expect(html).toContain('Untrusted');
			expect(html).toContain(escapeHtml(url.trim()));
		});

		it('styles sources and alternatives with classes and no style attribute under styling: classes', () => {
			const html = WebAdapter.renderCommandResult(
				{
					success: true,
					sources: [
						{ label: 'Docs', url: 'https://example.com/docs' },
						{ label: 'Unsafe', url: 'javascript:alert(1)' },
						{ label: 'Plain' },
					],
					alternatives: [{ command: 'todo-archive', description: 'Keep history' }],
				},
				{ styling: 'classes' }
			);

			expect(html).not.toMatch(/\sstyle\s*=/i);
			expect(html).toContain('class="afd-status-neutral afd-bold"');
			expect(html).toContain(
				'<a href="https://example.com/docs" class="afd-status-info" rel="noopener noreferrer" target="_blank">https://example.com/docs</a>'
			);
			expect(html).toContain('class="afd-status-info"');
			expect(html).toContain('class="afd-status-muted"');
		});
	});
});
